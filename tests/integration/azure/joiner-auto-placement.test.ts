// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { loadUntaggedWorklist } from '../../../server/usage/untagged-worklist'
import { placeCopilotDaysInDefaultProject } from '../../../server/usage/unaccounted-reconciliation'
import {
  WATERMARK_LOOKBACK_MS,
  type TelemetryReader,
  type UsageRecord,
} from '../../../server/azure/reader'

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

const REGION = '9c1e0000-0000-4000-8000-000000000001'
const OU = '9c1e0000-0000-4000-8000-000000000002'
const DEV = '9c1e0000-0000-4000-8000-000000000003'
const INST = '9c1e0000-0000-4000-8000-000000000004'
const INST_COPILOT = '9c1e0000-0000-4000-8000-000000000005'
const MINE = '9c1e0000-0000-4000-8000-000000000011'
const THEIRS = '9c1e0000-0000-4000-8000-000000000012'
const LAUNCHED = '9c1e0000-0000-4000-8000-000000000013'
const TAGGED = '9c1e0000-0000-4000-8000-000000000014'

// why(invariant): a session report's session id is a uuid (the table checks it), so the sessions that have one use real uuids.
const CONV_REPORTED = '9c1e0000-0000-4000-8000-0000000000a1'
const CONV_THEIRS = '9c1e0000-0000-4000-8000-0000000000a2'
const CONV_UNBOUND = '9c1e0000-0000-4000-8000-0000000000a3'

const FP_MINE = 'a'.repeat(64)
const FP_THEIRS = 'b'.repeat(64)
const FP_UNBOUND = 'c'.repeat(64)
const FP_LATER = 'd'.repeat(64)
const FP_TAGGED = 'e'.repeat(64)
const FP_REPORTED = 'f'.repeat(64)

let minute = 0
function span(o: {
  conv: string
  runId: string
  fp?: string
  launch?: string
  hash?: string
  ts?: string
}): UsageRecord {
  minute += 1
  return {
    tokens: 1000,
    tokenType: 'output',
    model: 'claude-fable-5',
    tsEvent: o.ts ?? `2026-07-02T09:${String(minute).padStart(2, '0')}:00Z`,
    sourceRunId: o.runId,
    claudeSessionId: o.conv,
    lawCostUsd: 1.5,
    ...(o.fp ? { repoFingerprint: o.fp } : {}),
    ...(o.launch ? { launchCodeHash: o.launch } : {}),
    ...(o.hash ? { projectCodeHash: o.hash } : {}),
  }
}

async function join(records: UsageRecord[], instance = INST) {
  const reader = new StubReader(new Map([[instance, records]])) as unknown as TelemetryReader
  return runReadJoiner(t.db, reader, { sessionIds: [instance] })
}

async function written(runId: string): Promise<{ project: string | null; basis: string | null }> {
  const [r] = await t.client<{ project: string | null; basis: string | null }[]>`
    SELECT p.code AS project, ar.project_basis AS basis
      FROM attribution_record ar LEFT JOIN project p ON p.id = ar.project_id
     WHERE ar.source_run_id = ${runId}`
  expect(r, `no ledger row for ${runId}`).toBeDefined()
  return { project: r!.project, basis: r!.basis }
}

async function setSwitch(on: boolean, onFrom = 0) {
  await t.client`UPDATE governance_setting SET value_numeric = ${on ? 1 : 0} WHERE key = 'work.detection_source' AND scope_type = 'platform'`
  await t.client`UPDATE governance_setting SET value_numeric = ${onFrom} WHERE key = 'work.detection_on_from' AND scope_type = 'platform'`
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'autop', 'Auto placement');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU}', '${REGION}', 'autop'::ltree, 'autop-bu', 'Auto BU', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${DEV}', 'oid-autop', 'dev@autop.test', '${REGION}', '${OU}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id) VALUES
      ('${MINE}', 'A-MINE', 'h-a-mine', 'Mine', 'internal', '${REGION}', '${OU}'),
      ('${THEIRS}', 'A-THEIRS', 'h-a-theirs', 'Theirs', 'internal', '${REGION}', '${OU}'),
      ('${LAUNCHED}', 'A-LAUNCH', 'h-a-launch', 'Launched', 'internal', '${REGION}', '${OU}'),
      ('${TAGGED}', 'A-TAGGED', 'h-a-tagged', 'Tagged', 'internal', '${REGION}', '${OU}');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${MINE}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange),
      ('${LAUNCHED}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange),
      ('${TAGGED}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash,
       ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
    VALUES
      ('${INST}', 'oid-autop', 'dev@autop.test', '${DEV}', 'claude-code', 'hashAutop',
       '2026-07-01 00:00:00+00', '2026-07-31 23:59:00+00', '${REGION}', '${OU}', '${OU}', 'unassigned'),
      ('${INST_COPILOT}', 'oid-autop', 'dev@autop.test', '${DEV}', 'copilot-cli', 'hashAutopCopilot',
       '2026-07-01 00:00:00+00', '2026-07-31 23:59:00+00', '${REGION}', '${OU}', '${OU}', 'unassigned');
    INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, effective_from, repo_fingerprint, source) VALUES
      ('github', NULL, '${MINE}', '2026-07-01T00:00:00Z', '${FP_MINE}', 'manual'),
      ('github', 'acme/theirs', '${THEIRS}', '2026-07-01T00:00:00Z', '${FP_THEIRS}', 'manual'),
      ('github', 'acme/later', '${MINE}', '2026-07-02T09:30:00Z', '${FP_LATER}', 'manual'),
      ('github', 'acme/tagged', '${MINE}', '2026-07-01T00:00:00Z', '${FP_TAGGED}', 'manual'),
      ('github', 'acme/reported', '${MINE}', '2026-07-01T00:00:00Z', '${FP_REPORTED}', 'manual');
    INSERT INTO session_assignment (claude_session_id, teammate_id, project_id, source) VALUES
      ('conv-tagged', '${DEV}', '${TAGGED}', 'manual');
  `)
  await setSwitch(true)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('placement by the organisation repo binding and the launch claim', () => {
  it("places a member's work by the binding, named or not", async () => {
    await join([span({ conv: 'conv-bound', runId: 'bound', fp: FP_MINE })])
    expect(await written('bound')).toEqual({ project: 'A-MINE', basis: 'repo-binding' })
  })

  it("reads a Claude session's fingerprint from its session report when the records carry none", async () => {
    await t.client`INSERT INTO session_instance_report (claude_session_id, instance_id, repo_fingerprint)
                   VALUES (${CONV_REPORTED}, ${INST}::uuid, ${FP_REPORTED})`
    await join([span({ conv: CONV_REPORTED, runId: 'reported' })])
    expect(await written('reported')).toEqual({ project: 'A-MINE', basis: 'repo-binding' })
  })

  it('leaves a non-member waiting, and Home offers the bound project as the suggestion', async () => {
    await t.client`INSERT INTO session_instance_report (claude_session_id, instance_id, repo_fingerprint)
                   VALUES (${CONV_THEIRS}, ${INST}::uuid, ${FP_THEIRS}), (${CONV_UNBOUND}, ${INST}::uuid, ${FP_UNBOUND})`
    await join([
      span({ conv: CONV_THEIRS, runId: 'theirs', fp: FP_THEIRS }),
      span({ conv: CONV_UNBOUND, runId: 'unbound' }),
    ])
    expect(await written('theirs')).toEqual({ project: null, basis: null })
    expect(await written('unbound')).toEqual({ project: null, basis: null })

    const wl = await loadUntaggedWorklist(t.db as never, DEV, new Date().toISOString())
    const byFp = new Map((wl.repo_groups ?? []).map((g) => [g.repo_fingerprint, g]))
    expect(byFp.get(FP_THEIRS)).toMatchObject({
      sessions: 1,
      session_ids: [CONV_THEIRS],
      suggested_project: { id: THEIRS, code: 'A-THEIRS', name: 'Theirs' },
    })
    expect(byFp.get(FP_UNBOUND)).toMatchObject({
      sessions: 1,
      session_ids: [CONV_UNBOUND],
      suggested_project: null,
    })
  })

  it('honours the launch claim for a member, and ignores one that names no project', async () => {
    await join([
      span({ conv: 'conv-launch', runId: 'launch', launch: 'h-a-launch' }),
      span({ conv: 'conv-launch-bad', runId: 'launch-bad', launch: 'h-a-nobody' }),
    ])
    expect(await written('launch')).toEqual({ project: 'A-LAUNCH', basis: 'launch' })
    expect(await written('launch-bad')).toEqual({ project: null, basis: null })
  })

  it('keeps the person tag and the committed .tokenscope above a binding', async () => {
    await join([
      span({ conv: 'conv-tagged', runId: 'tag-wins', fp: FP_TAGGED }),
      span({ conv: 'conv-file', runId: 'file-wins', fp: FP_TAGGED, hash: 'h-a-launch' }),
    ])
    expect(await written('tag-wins')).toEqual({ project: 'A-TAGGED', basis: 'person-tag' })
    expect(await written('file-wins')).toEqual({ project: 'A-LAUNCH', basis: 'repo-claim' })
  })

  it('applies a binding to work after its effective_from only', async () => {
    await join([
      span({
        conv: 'conv-later',
        runId: 'before-binding',
        fp: FP_LATER,
        ts: '2026-07-02T09:10:00Z',
      }),
      span({
        conv: 'conv-later',
        runId: 'after-binding',
        fp: FP_LATER,
        ts: '2026-07-02T09:50:00Z',
      }),
    ])
    expect(await written('before-binding')).toEqual({ project: null, basis: null })
    expect(await written('after-binding')).toEqual({ project: 'A-MINE', basis: 'repo-binding' })
  })

  it('a Copilot session with no report gets one from its earliest usage fingerprint, so Home can group it; a Claude one does not', async () => {
    const conv = '9a1e0000-0000-4000-8000-0000000e0001'
    const FP_FIRST = '9'.repeat(64)
    const FP_LATER_REPO = '8'.repeat(64)
    // why(invariant): the joiner prices a Copilot row from its AI units and skips one without them, so these spans carry some.
    const copilot = (r: UsageRecord): UsageRecord => ({ ...r, nanoAiu: 1_000_000_000 })
    await join(
      [
        copilot(span({ conv, runId: 'usage-later', fp: FP_LATER_REPO, ts: '2026-07-03T10:00:00Z' })),
        copilot(span({ conv, runId: 'usage-first', fp: FP_FIRST, ts: '2026-07-03T09:00:00Z' })),
      ],
      INST_COPILOT,
    )
    expect(await written('usage-first')).toEqual({ project: null, basis: null })
    const rows = await t.client<{ repo_fingerprint: string | null; instance_id: string }[]>`
      SELECT repo_fingerprint, instance_id::text FROM session_instance_report WHERE claude_session_id = ${conv}`
    expect(rows).toEqual([{ repo_fingerprint: FP_FIRST, instance_id: INST_COPILOT }])
    const wl = await loadUntaggedWorklist(t.db as never, DEV, new Date().toISOString())
    const group = (wl.repo_groups ?? []).find((g) => g.repo_fingerprint === FP_FIRST)
    expect(group).toMatchObject({ sessions: 1, session_ids: [conv], suggested_project: null })

    const claudeConv = '9a1e0000-0000-4000-8000-0000000e0002'
    // why(invariant): the Claude instance's watermark follows this span, so it stays before the next test's 2 July 11:00 spans, which would otherwise fall behind it and never be read.
    await join([span({ conv: claudeConv, runId: 'claude-usage-fp', fp: FP_FIRST, ts: '2026-07-02T10:00:00Z' })])
    expect(await t.client`SELECT 1 FROM session_instance_report WHERE claude_session_id = ${claudeConv}`).toHaveLength(0)
  })

  it('places as today while the organisation switch is off, or its date has not come', async () => {
    await setSwitch(false)
    await join([span({ conv: 'conv-off', runId: 'switch-off', fp: FP_MINE, launch: 'h-a-launch', ts: '2026-07-02T11:00:00Z' })])
    expect(await written('switch-off')).toEqual({ project: null, basis: null })

    await setSwitch(true, 4_102_444_800)
    await join([span({ conv: 'conv-future', runId: 'switch-future', fp: FP_MINE, ts: '2026-07-02T11:01:00Z' })])
    expect(await written('switch-future')).toEqual({ project: null, basis: null })

    const wl = await loadUntaggedWorklist(t.db as never, DEV, new Date().toISOString())
    expect(wl.repo_groups ?? []).toEqual([])
    await setSwitch(true)
  })
})

describe("a person's default Copilot project", () => {
  const day = '2026-07-03'
  async function copilotDay(tool: string, d: string, basis: string | null = null): Promise<string> {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, project_basis)
      VALUES (${DEV}::uuid, ${REGION}::uuid, ${OU}::uuid, ${d}::date, ${tool}, ${tool === 'copilot-agent' ? 'coding-agent' : 'interactive'}, 4, 0, 'api-reconciled', ${basis})
      RETURNING id::text AS id`
    return r!.id
  }
  async function placed(id: string) {
    const [r] = await t.client<{ project: string | null; basis: string | null }[]>`
      SELECT p.code AS project, u.project_basis AS basis
        FROM unaccounted_usage u LEFT JOIN project p ON p.id = u.project_id WHERE u.id = ${id}::uuid`
    return r!
  }
  const run = () =>
    t.db.transaction((tx) =>
      placeCopilotDaysInDefaultProject(tx as never, {
        startDate: '2026-07-01',
        endDate: '2026-07-31',
      }),
    )

  it('places an unplaced Copilot day in the default project, marked as default, and nothing else', async () => {
    const copilot = await copilotDay('copilot-cli', day)
    const claude = await copilotDay('claude-code', day)
    const decided = await copilotDay('copilot-agent', day, 'person-none')
    await t.client`INSERT INTO copilot_default_project (teammate_id, project_id) VALUES (${DEV}::uuid, ${MINE}::uuid)`
    await run()
    expect(await placed(copilot)).toEqual({ project: 'A-MINE', basis: 'default-project' })
    expect(await placed(claude)).toEqual({ project: null, basis: null })
    expect(await placed(decided)).toEqual({ project: null, basis: 'person-none' })
  })

  it('leaves a day alone when the person is not a member of the default project, or the switch is off', async () => {
    await t.client`UPDATE copilot_default_project SET project_id = ${THEIRS}::uuid WHERE teammate_id = ${DEV}::uuid`
    const notMember = await copilotDay('copilot-cli', '2026-07-04')
    await run()
    expect(await placed(notMember)).toEqual({ project: null, basis: null })

    await t.client`UPDATE copilot_default_project SET project_id = ${MINE}::uuid WHERE teammate_id = ${DEV}::uuid`
    await setSwitch(false)
    await run()
    expect(await placed(notMember)).toEqual({ project: null, basis: null })
    await setSwitch(true)
    await run()
    expect(await placed(notMember)).toEqual({ project: 'A-MINE', basis: 'default-project' })
  })

  it('a placed day follows the setting: back to waiting when the switch goes off or the default is cleared, never touching a decision', async () => {
    await t.client`DELETE FROM copilot_default_project`
    await t.client`INSERT INTO copilot_default_project (teammate_id, project_id) VALUES (${DEV}::uuid, ${MINE}::uuid)`
    const follows = await copilotDay('copilot-cli', '2026-07-05')
    const decided = await copilotDay('copilot-agent', '2026-07-05', 'person-none')
    await run()
    expect(await placed(follows)).toEqual({ project: 'A-MINE', basis: 'default-project' })

    await setSwitch(false)
    await run()
    expect(await placed(follows)).toEqual({ project: null, basis: null })
    await setSwitch(true)
    await run()
    expect(await placed(follows)).toEqual({ project: 'A-MINE', basis: 'default-project' })

    await t.client`DELETE FROM copilot_default_project WHERE teammate_id = ${DEV}::uuid`
    await run()
    expect(await placed(follows)).toEqual({ project: null, basis: null })
    expect(await placed(decided)).toEqual({ project: null, basis: 'person-none' })
  })

  it('reaches every open month, even one before a closed month, never a closed one, and stops at a project end exclusive at midnight UTC', async () => {
    const ENDS = '9c1e0000-0000-4000-8000-000000000015'
    await t.client.unsafe(`
      INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES
        ('${ENDS}', 'A-ENDS', 'h-a-ends', 'Ends', 'internal', '${REGION}', '${OU}', '2026-09-01T00:00:00Z');
      INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
        ('${ENDS}', '${DEV}', '[2026-01-01,2099-01-01)'::tstzrange);`)
    await t.client`DELETE FROM copilot_default_project WHERE teammate_id = ${DEV}::uuid`
    await t.client`INSERT INTO copilot_default_project (teammate_id, project_id) VALUES (${DEV}::uuid, ${ENDS}::uuid)`
    const closedDay = await copilotDay('copilot-cli', '2026-08-03')
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, basis, snapshot_version, units_recorded)
      VALUES ('2026-08-01'::date, now(), 'project-homed', 2, false)`
    const lastDay = await copilotDay('copilot-cli', '2026-07-09')
    const endDay = await copilotDay('copilot-cli', '2026-09-01')
    await t.db.transaction((tx) => placeCopilotDaysInDefaultProject(tx as never, { startDate: '2026-07-20', endDate: '2026-07-31' }))
    expect(await placed(lastDay)).toEqual({ project: 'A-ENDS', basis: 'default-project' })
    expect(await placed(endDay)).toEqual({ project: null, basis: null })
    expect(await placed(closedDay)).toEqual({ project: null, basis: null })
  })
})
