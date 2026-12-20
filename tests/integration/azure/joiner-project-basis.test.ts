// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { tagSessionTx } from '../../../server/utils/tag-session'
import { WATERMARK_LOOKBACK_MS, type TelemetryReader, type UsageRecord } from '../../../server/azure/reader'

type TagTx = Parameters<typeof tagSessionTx>[0]

let t: TestDb

class StubReader {
  constructor(public readonly map: Map<string, UsageRecord[]>) {}
  async getSessionUsage(sessionId: string, sinceTsEvent?: Date): Promise<UsageRecord[]> {
    const all = this.map.get(sessionId) ?? []
    if (!sinceTsEvent) return all
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    return all.filter((u) => new Date(u.tsEvent).getTime() > cutoff)
  }
}

const REGION = '9b1e0000-0000-4000-8000-000000000001'
const OU = '9b1e0000-0000-4000-8000-000000000002'
const DEV = '9b1e0000-0000-4000-8000-000000000003'
const INST = '9b1e0000-0000-4000-8000-000000000004'
const MINE = '9b1e0000-0000-4000-8000-000000000011'
const THEIRS = '9b1e0000-0000-4000-8000-000000000012'
const ENDED = '9b1e0000-0000-4000-8000-000000000013'

let minute = 0
function span(o: { conv: string; runId: string; hash?: string }): UsageRecord {
  minute += 1
  return {
    tokens: 1000,
    tokenType: 'output',
    model: 'claude-fable-5',
    tsEvent: new Date(Date.UTC(2026, 6, 2, 9, minute)).toISOString(),
    sourceRunId: o.runId,
    claudeSessionId: o.conv,
    lawCostUsd: 1.5,
    ...(o.hash === undefined ? {} : { projectCodeHash: o.hash }),
  }
}

async function join(records: UsageRecord[]) {
  const reader = new StubReader(new Map([[INST, records]])) as unknown as TelemetryReader
  return runReadJoiner(t.db, reader, { sessionIds: [INST] })
}

async function written(runId: string): Promise<{ project: string | null; basis: string | null }> {
  const [r] = await t.client<{ project: string | null; basis: string | null }[]>`
    SELECT p.code AS project, ar.project_basis AS basis
      FROM attribution_record ar LEFT JOIN project p ON p.id = ar.project_id
     WHERE ar.source_run_id = ${runId}`
  expect(r, `no ledger row for ${runId}`).toBeDefined()
  return { project: r!.project, basis: r!.basis }
}

function tagProject(conv: string, projectVal: string | null) {
  return t.db.transaction((tx) =>
    tagSessionTx(
      tx as unknown as TagTx,
      DEV,
      conv,
      { setProject: true, projectVal, setActivity: false, activityVal: null },
      { actorSystem: 'test' },
    ),
  )
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'basis', 'Basis');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU}', '${REGION}', 'basis'::ltree, 'basis-bu', 'Basis BU', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${DEV}', 'oid-basis', 'dev@basis.test', '${REGION}', '${OU}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES
      ('${MINE}', 'B-MINE', 'h-b-mine', 'Mine', 'internal', '${REGION}', '${OU}', NULL),
      ('${THEIRS}', 'B-THEIRS', 'h-b-theirs', 'Theirs', 'internal', '${REGION}', '${OU}', NULL),
      ('${ENDED}', 'B-ENDED', 'h-b-ended', 'Ended', 'internal', '${REGION}', '${OU}', '2026-06-01T00:00:00Z');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${MINE}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange),
      ('${ENDED}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash,
       ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
    VALUES
      -- The real device shape: enrolled with no project of its own ('attested' requires one).
      ('${INST}', 'oid-basis', 'dev@basis.test', '${DEV}', 'claude-code', 'hashBasis',
       '2026-07-01 00:00:00+00', '2026-07-31 23:59:00+00', '${REGION}', '${OU}', '${OU}', 'unassigned');
    -- Decisions already on record before the device's usage is read.
    INSERT INTO session_assignment (claude_session_id, teammate_id, project_id, source) VALUES
      ('conv-tagged', '${DEV}', '${MINE}', 'manual'),
      ('conv-tagged-theirs', '${DEV}', '${THEIRS}', 'manual');
    INSERT INTO session_assignment (claude_session_id, teammate_id, no_project, source) VALUES
      ('conv-none', '${DEV}', TRUE, 'manual');
    -- A dismissal is about an amount: one well above what this file's reads add, or the sweep
    -- of an outgrown dismissal (server/utils/stale-dismissals.ts) hands the session back to
    -- the ladder at the end of the very read under test.
    INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, dismissed_cost_usd, source) VALUES
      ('conv-dismissed', '${DEV}', now(), 50, 'manual');
  `)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the device reader writes the basis where it writes the project', () => {
  it('says which of the two brought an accepted project', async () => {
    await join([
      span({ conv: 'conv-claim', runId: 'claim', hash: 'h-b-mine' }),
      span({ conv: 'conv-tagged', runId: 'fallback' }),
    ])
    expect(await written('claim')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
    expect(await written('fallback')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
  })

  it('the gate is unchanged, and a row it refused says so', async () => {
    await join([
      span({ conv: 'conv-claim-theirs', runId: 'gate-claim', hash: 'h-b-theirs' }),
      span({ conv: 'conv-tagged-theirs', runId: 'gate-fallback' }),
    ])
    expect(await written('gate-claim')).toEqual({ project: null, basis: 'dropped-by-gate' })
    expect(await written('gate-fallback')).toEqual({ project: null, basis: 'dropped-by-gate' })
  })

  it('a session the person said is not on a project keeps saying so for later rows', async () => {
    await join([
      span({ conv: 'conv-none', runId: 'none' }),
      span({ conv: 'conv-dismissed', runId: 'dismissed' }),
    ])
    expect(await written('none')).toEqual({ project: null, basis: 'person-none' })
    expect(await written('dismissed')).toEqual({ project: null, basis: 'person-none' })
    const audits = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
       WHERE event_type IN ('attribution-unknown-project', 'attribution-spill-unauthorized')
         AND payload->>'project_code_hash' LIKE '\\_\\_%'`
    expect(Number(audits[0]!.n)).toBe(0)
  })

  it("the person's answer comes before the repository's .tokenscope", async () => {
    await join([
      span({ conv: 'conv-none', runId: 'none-with-claim', hash: 'h-b-mine' }),
      span({ conv: 'conv-tagged', runId: 'tag-with-claim', hash: 'h-b-theirs' }),
    ])
    expect(await written('none-with-claim')).toEqual({ project: null, basis: 'person-none' })
    expect(await written('tag-with-claim')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
  })

  it("a tag that agrees with .tokenscope still counts the repository's claim", async () => {
    await join([span({ conv: 'conv-tagged', runId: 'tag-agrees', hash: 'h-b-mine' })])
    expect(await written('tag-agrees')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
  })

  it('a record whose write failed is read again, though a later one was stored', async () => {
    await t.client.unsafe(`
      CREATE FUNCTION refuse_boom() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.source_run_id = 'boom' THEN RAISE EXCEPTION 'refused'; END IF;
        IF NEW.source_run_id = 'stored-later' THEN
          UPDATE instance_attestation SET joiner_reread_from = NULL WHERE instance_id = NEW.instance_id;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_boom BEFORE INSERT ON attribution_record FOR EACH ROW EXECUTE FUNCTION refuse_boom();
    `)
    const missed = span({ conv: 'conv-untagged', runId: 'boom', hash: 'h-b-mine' })
    minute += 20
    const later = span({ conv: 'conv-untagged', runId: 'stored-later' })

    expect((await join([later, missed])).errors).toBe(1)
    const [marked] = await t.client<{ joiner_reread_from: string | null }[]>`
      SELECT joiner_reread_from::text AS joiner_reread_from FROM instance_attestation WHERE instance_id = ${INST}::uuid`
    const unheldByAnyRunningRead = new Date(missed.tsEvent).getTime()
    expect(new Date(marked!.joiner_reread_from!).getTime()).toBeLessThan(unheldByAnyRunningRead)
    await t.client.unsafe('DROP TRIGGER refuse_boom ON attribution_record; DROP FUNCTION refuse_boom()')
    expect((await join([later, missed])).errors).toBe(0)

    expect(await written('boom')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
    const [device] = await t.client<{ joiner_reread_from: string | null }[]>`
      SELECT joiner_reread_from::text AS joiner_reread_from FROM instance_attestation WHERE instance_id = ${INST}::uuid`
    expect(device!.joiner_reread_from).toBeNull()
  })

  it('a failed write of late events alone still marks the device', async () => {
    await t.client.unsafe(`
      CREATE FUNCTION refuse_late() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.source_run_id = 'late' THEN RAISE EXCEPTION 'refused'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_late BEFORE INSERT ON attribution_record FOR EACH ROW EXECUTE FUNCTION refuse_late();
    `)
    const newest = span({ conv: 'conv-untagged', runId: 'newest' })
    await join([newest])
    const insideTheLookback = new Date(Date.parse(newest.tsEvent) - 120_000).toISOString()
    const late = { ...span({ conv: 'conv-untagged', runId: 'late' }), tsEvent: insideTheLookback }

    expect((await join([late])).errors).toBe(1)
    const [marked] = await t.client<{ joiner_reread_from: string | null }[]>`
      SELECT joiner_reread_from::text AS joiner_reread_from FROM instance_attestation WHERE instance_id = ${INST}::uuid`
    expect(marked!.joiner_reread_from).not.toBeNull()
    await t.client.unsafe('DROP TRIGGER refuse_late ON attribution_record; DROP FUNCTION refuse_late()')
    expect((await join([late])).errors).toBe(0)

    expect(await written('late')).toBeDefined()
  })

  it('a mark another read set while this one was fetching is left for the next read', async () => {
    minute += 20
    const reader = new StubReader(new Map([[INST, [span({ conv: 'conv-untagged', runId: 'fetched-early' })]]]))
    const fetch = reader.getSessionUsage.bind(reader)
    reader.getSessionUsage = async (...args: Parameters<typeof fetch>) => {
      const usage = await fetch(...args)
      await t.client`UPDATE instance_attestation SET joiner_reread_from = '2026-07-02T09:00:00Z' WHERE instance_id = ${INST}::uuid`
      return usage
    }
    await runReadJoiner(t.db, reader as unknown as TelemetryReader, { sessionIds: [INST] })

    const markedDevices = async () =>
      (await t.client`SELECT 1 FROM instance_attestation WHERE instance_id = ${INST}::uuid AND joiner_reread_from IS NOT NULL`).length
    expect(await markedDevices()).toBe(1)
    await join([])
    await join([span({ conv: 'conv-untagged', runId: 'next-read' })])
    expect(await markedDevices()).toBe(0)
  })

  it("a dismissal does not outrank the repository's .tokenscope", async () => {
    await join([span({ conv: 'conv-dismissed', runId: 'dismissed-with-claim', hash: 'h-b-mine' })])
    expect(await written('dismissed-with-claim')).toEqual({ project: 'B-MINE', basis: 'repo-claim' })
  })

  it('writes no basis where nothing decided the row: the ladder does', async () => {
    await join([
      span({ conv: 'conv-untagged', runId: 'untagged' }),
      span({ conv: 'conv-unknown', runId: 'unknown', hash: 'h-b-nobody' }),
      span({ conv: 'conv-ended', runId: 'past-end', hash: 'h-b-ended' }),
    ])
    expect(await written('untagged')).toEqual({ project: null, basis: null })
    expect(await written('unknown')).toEqual({ project: null, basis: null })
    expect(await written('past-end')).toEqual({ project: null, basis: null })
  })

  it('follows the answer as it changes: "No budget", then a project', async () => {
    await join([span({ conv: 'conv-follow', runId: 'follow-first' })])
    expect(await written('follow-first')).toEqual({ project: null, basis: null })

    await tagProject('conv-follow', null)
    expect(await written('follow-first')).toEqual({ project: null, basis: 'person-none' })
    await join([span({ conv: 'conv-follow', runId: 'follow-later' })])
    expect(await written('follow-later')).toEqual({ project: null, basis: 'person-none' })

    await tagProject('conv-follow', MINE)
    expect(await written('follow-first')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
    expect(await written('follow-later')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
    await join([span({ conv: 'conv-follow', runId: 'follow-last' })])
    expect(await written('follow-last')).toEqual({ project: 'B-MINE', basis: 'person-tag' })
  })

  it('a tag to a budget an assignment covers places later records without membership', async () => {
    await t.client.begin(async (tx) => {
      await tx`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)
               ON CONFLICT (key) DO UPDATE SET ai_budget = true`
      const [a] = await tx<{ id: string }[]>`
        INSERT INTO usage_assignment (status, created_by, from_day, to_day)
        VALUES ('active', ${DEV}::uuid, '2026-07-01', '2026-07-31') RETURNING id::text AS id`
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${THEIRS}::uuid, 100)`
      await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${DEV}::uuid)`
      await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
      await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    })

    await join([span({ conv: 'conv-tagged-theirs', runId: 'covered' })])

    expect(await written('covered')).toEqual({ project: 'B-THEIRS', basis: 'person-tag' })
  })
})
