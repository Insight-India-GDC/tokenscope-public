// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReconcileEngine } from '../../../server/reconciliation/engine'
import type { LoginDayAssertions, ReconciledLine } from '../../../server/reconciliation/types'
import { discoverGithubConsumptionSources, sourceForGithubEnterprise } from '../../../server/workers/provider-transform-github'

let t: TestDb
let p = ''
let q = ''
const NOW = new Date('2026-06-08T12:00:00.000Z')
const DAY = '2026-06-08'
const ENT = 'ent-dc'

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac-dc', 'APAC')`
  const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-dc'`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (gen_random_uuid(), ${region!.id}, 'apac.dc', 'dc-bu', 'DC BU', 'bu', true)`
  const [org] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'dc-bu'`
  for (const oid of ['oid-dc-p', 'oid-dc-q']) {
    await t.client`
      INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES (gen_random_uuid(), ${oid}, ${`${oid}@example.com`}, ${region!.id}, ${org!.id})`
  }
  const [tp] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-dc-p'`
  const [tq] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-dc-q'`
  p = tp!.id
  q = tq!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM reconciliation_record`
  await t.client`DELETE FROM attribution_record`
  await t.client`DELETE FROM provider_usage_late_arrival`
  await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
  await t.client`DELETE FROM reporting_snapshot WHERE period_month = '2026-06-01'::date`
})

type Category = 'copilot_interactive' | 'copilot_code_review' | 'copilot_coding_agent'

function cl(teammateId: string, category: Category, usd: string, login: string, over: Partial<ReconciledLine> = {}): ReconciledLine {
  const n = Number(usd)
  return {
    provider: 'github',
    enterpriseRef: ENT,
    licenseOrg: 'org-dc',
    periodDate: DAY,
    subject: { kind: 'teammate', teammateId },
    category,
    unit: { quantity: Number.isFinite(n) ? n * 100 : 0, unitType: 'ai-credits' },
    rateUsdPerUnit: '0.01',
    amountUsd: usd,
    spendClass: 'indicative',
    indicativeReason: 'copilot-pre-billing',
    raw: { login, licenseOrg: 'org-dc', periodDate: DAY, category, items: [{ sku: `${category}-${usd}` }] },
    ...over,
  }
}

function asserted(logins: string[], failed = 0): LoginDayAssertions {
  return { enterpriseRef: ENT, asserted: new Map([[DAY, new Set(logins)]]), failed }
}

async function workerRun(startedAt: string): Promise<string> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO worker_run (worker_name, started_at, status) VALUES ('test-copilot-day', ${startedAt}::timestamptz, 'success')
    RETURNING id::text AS id`
  return r!.id
}

async function rows(teammateId?: string) {
  return t.client<{ teammate_id: string; category: string; usd: string; status: string; run_id: string | null; computed_at: string }[]>`
    SELECT teammate_id::text AS teammate_id, category, actual_usd::text AS usd, status, run_id::text AS run_id, computed_at::text AS computed_at
      FROM reconciliation_record
     WHERE provider = 'github' AND (${teammateId ?? null}::uuid IS NULL OR teammate_id = ${teammateId ?? null}::uuid)
     ORDER BY teammate_id, category, status`
}

async function live(teammateId: string): Promise<Array<[string, number]>> {
  return (await rows(teammateId)).filter((r) => r.status === 'proposed').map((r) => [r.category, Number(r.usd)])
}

async function surfaceTotal(teammateId: string): Promise<number> {
  const [r] = await t.client<{ usd: string }[]>`
    SELECT COALESCE(SUM(usage_usd), 0)::text AS usd FROM v_copilot_surface_daily WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
  return Number(r!.usd)
}

const PAT_DAY = () => [
  cl(p, 'copilot_interactive', '20.00', 'a'),
  cl(p, 'copilot_code_review', '7.00', 'a'),
  cl(p, 'copilot_coding_agent', '5.00', 'a'),
]

describe('a corrected Copilot day replaces the day', () => {
  it('1. a category GitHub no longer reports is retired; an unchanged one stays live and untouched; the day reads the new total', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const agentBefore = (await rows(p)).find((r) => r.category === 'copilot_coding_agent')!
    const r = await runReconcileEngine(
      t.db,
      [cl(p, 'copilot_interactive', '27.00', 'a'), cl(p, 'copilot_coding_agent', '5.00', 'a')],
      { now: NOW, assertions: asserted(['a']) },
    )
    expect(r.superseded).toBe(1)
    expect(await live(p)).toEqual([['copilot_coding_agent', 5], ['copilot_interactive', 27]])
    const after = await rows(p)
    expect(after.find((x) => x.category === 'copilot_code_review')!.status).toBe('superseded')
    expect(after.find((x) => x.category === 'copilot_coding_agent')!.computed_at).toBe(agentBefore.computed_at)
    expect(await surfaceTotal(p)).toBeCloseTo(32, 6)
    expect(r.changedDays).toEqual([DAY])
  })

  it('2. a PAT day then an App day for the same login leaves one interactive row; App then PAT leaves PAT\'s categories', async () => {
    const app = (usd: string) =>
      cl(p, 'copilot_interactive', usd, 'a', { raw: { login: 'a', periodDate: DAY, credits: Number(usd) * 100, record: { used_cli: true } } })
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [app('30.00')], { now: NOW, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([['copilot_interactive', 30]])

    await t.client`DELETE FROM reconciliation_record`
    await runReconcileEngine(t.db, [app('30.00')], { now: NOW, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([['copilot_code_review', 7], ['copilot_coding_agent', 5], ['copilot_interactive', 20]])
  })

  it('3. a login-day corrected to no usage retires its rows and the day reads $0', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const r = await runReconcileEngine(t.db, [], { now: NOW, assertions: asserted(['a']) })
    expect(r.superseded).toBe(3)
    expect(await live(p)).toEqual([])
    expect(await surfaceTotal(p)).toBe(0)
  })

  it('4. a login-day whose fetch failed writes and retires nothing, and is counted', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const before = await rows(p)
    const r = await runReconcileEngine(t.db, [], { now: NOW, assertions: { enterpriseRef: ENT, asserted: new Map(), failed: 1 } })
    expect(r.unasserted).toBe(1)
    expect(r.superseded).toBe(0)
    expect(await rows(p)).toEqual(before)
  })

  it('5. two logins on one person, one failed: nothing written or retired', async () => {
    await runReconcileEngine(
      t.db,
      [cl(p, 'copilot_interactive', '12.00', 'a'), cl(p, 'copilot_interactive', '8.00', 'b')],
      { now: NOW, assertions: asserted(['a', 'b']) },
    )
    expect(await live(p)).toEqual([['copilot_interactive', 20]])
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '15.00', 'a')], { now: NOW, assertions: asserted(['a'], 1) })
    expect(r.held).toBe(1)
    expect(await live(p)).toEqual([['copilot_interactive', 20]])
  })

  it('6. a login moved to another person moves its money; a merged row also naming a failed login stays as it was', async () => {
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'l')], { now: NOW, assertions: asserted(['l']) })
    await runReconcileEngine(t.db, [cl(q, 'copilot_interactive', '20.00', 'l')], { now: NOW, assertions: asserted(['l']) })
    expect(await live(p)).toEqual([])
    expect(await live(q)).toEqual([['copilot_interactive', 20]])

    await t.client`DELETE FROM reconciliation_record`
    await runReconcileEngine(
      t.db,
      [cl(p, 'copilot_interactive', '12.00', 'l'), cl(p, 'copilot_interactive', '8.00', 'm')],
      { now: NOW, assertions: asserted(['l', 'm']) },
    )
    await runReconcileEngine(t.db, [cl(q, 'copilot_interactive', '12.00', 'l')], { now: NOW, assertions: asserted(['l'], 1) })
    expect(await live(p)).toEqual([['copilot_interactive', 20]])
    expect(await live(q)).toEqual([])
  })

  it('9. a line the engine skips (non-finite amount) leaves its group as stored', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', 'not-a-number', 'a')], { now: NOW, assertions: asserted(['a']) })
    expect(r.skippedInvalid).toBe(1)
    expect(r.superseded).toBe(0)
    expect(await live(p)).toEqual([['copilot_code_review', 7], ['copilot_coding_agent', 5], ['copilot_interactive', 20]])
  })

  it('5b. a person whose second login failed on a first pull gets nothing written, before any row links the logins', async () => {
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '12.00', 'a')], {
      now: NOW,
      assertions: { ...asserted(['a'], 1), heldTeammates: new Map([[DAY, new Set([p])]]) },
    })
    expect(r.held).toBe(1)
    expect(r.unasserted).toBe(1)
    expect(await live(p)).toEqual([])
  })

  it('9c. an invalid line on one login holds the person\'s valid line on another, and is counted', async () => {
    const r = await runReconcileEngine(
      t.db,
      [cl(p, 'copilot_interactive', 'not-a-number', 'a'), cl(p, 'copilot_interactive', '8.00', 'b')],
      { now: NOW, assertions: asserted(['a', 'b']) },
    )
    expect(r.skippedInvalid).toBe(1)
    expect(r.unasserted).toBe(1)
    expect(r.held).toBe(1)
    expect(await live(p)).toEqual([])
  })

  it('8. a stored group whose login the adapter no longer fetches stays as stored and is counted as held', async () => {
    await runReconcileEngine(t.db, [cl(q, 'copilot_interactive', '9.00', 'gone')], { now: NOW, assertions: asserted(['gone']) })
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW, assertions: asserted(['a']) })
    expect(r.held).toBe(1)
    expect(await live(q)).toEqual([['copilot_interactive', 9]])
    const fallback = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW })
    expect(fallback.held).toBe(0)
  })

  it('9b. a line whose person has no unit leaves its group as stored', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const nobody = '9a1e0000-0000-4000-8000-0000000000dc'
    const r = await runReconcileEngine(
      t.db,
      [cl(p, 'copilot_interactive', '27.00', 'a'), cl(nobody, 'copilot_interactive', '3.00', 'a')],
      { now: NOW, assertions: asserted(['a']) },
    )
    expect(r.skippedUnresolved).toBe(1)
    expect(await live(p)).toEqual([['copilot_code_review', 7], ['copilot_coding_agent', 5], ['copilot_interactive', 20]])
  })

  it('10. below the archive floor nothing is written or retired and a late arrival is recorded; a recorded month takes the correction', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    await t.client`UPDATE provider_usage_archive_state SET archived_through = '2026-06-30'::date WHERE id = 'singleton'`
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, assertions: asserted(['a']) })
    expect(r.superseded).toBe(0)
    expect(await live(p)).toEqual([['copilot_code_review', 7], ['copilot_coding_agent', 5], ['copilot_interactive', 20]])
    const late = await t.client<{ source: string }[]>`SELECT source FROM provider_usage_late_arrival WHERE date = ${DAY}::date`
    expect(late.map((x) => x.source)).toEqual([`reconciliation:github:${ENT}`])

    await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, basis, snapshot_version, units_recorded)
      VALUES ('2026-06-01'::date, now(), 'project-homed', 2, false)`
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([['copilot_interactive', 27]])
  })
})

describe('a stale fetch is refused (freshness)', () => {
  it('11. a row a later run wrote holds the group; so does a later run\'s retirement; a row with no run counts as older', async () => {
    const early = await workerRun('2026-06-08T10:00:00Z')
    const late = await workerRun('2026-06-08T11:00:00Z')
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, runId: late, assertions: asserted(['a']) })
    const held = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, runId: early, assertions: asserted(['a']) })
    expect(held.held).toBe(1)
    expect(await live(p)).toEqual([['copilot_code_review', 7], ['copilot_coding_agent', 5], ['copilot_interactive', 20]])

    await runReconcileEngine(t.db, [], { now: NOW, runId: late, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([])
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, runId: early, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([])

    await t.client`DELETE FROM reconciliation_record`
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, runId: early, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([['copilot_interactive', 27]])
  })

  it('11. a matched refresh stamps its run, so a later fetch is seen as later', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${p}::uuid`
    await t.client`DELETE FROM instance_attestation WHERE instance_id = 'c0902222-2222-2222-2222-2222222222dc'`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-2222222222dc', 'oid-dc-p', 'oid-dc-p@example.com', ${p}, 'h-dc', 'DC', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-2222222222dc', ${p}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              10, 'tier-3', 'telemetry-only', '2026-06-08T12:00:00.000Z')`
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '0.15', 'a')], { now: NOW, assertions: asserted(['a']) })
    const run = await workerRun('2026-06-08T11:30:00Z')
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '0.10', 'a')], { now: NOW, runId: run, assertions: asserted(['a']) })
    const [row] = await t.client<{ disposition: string; run_id: string }[]>`
      SELECT disposition, run_id::text AS run_id FROM reconciliation_record WHERE teammate_id = ${p}::uuid AND status = 'proposed'`
    expect(row!.disposition).toBe('matched')
    expect(row!.run_id).toBe(run)
  })

  it('11c. a later run that finds the day unchanged stamps its rows, so an earlier fetch committing after it is held', async () => {
    const first = await workerRun('2026-06-08T09:00:00Z')
    const early = await workerRun('2026-06-08T10:00:00Z')
    const late = await workerRun('2026-06-08T11:00:00Z')
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW, runId: first, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW, runId: late, assertions: asserted(['a']) })
    expect((await rows(p)).map((r) => r.run_id)).toEqual([late])
    const stale = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, runId: early, assertions: asserted(['a']) })
    expect(stale.held).toBe(1)
    expect(await live(p)).toEqual([['copilot_interactive', 20]])
  })

  it('11d. a later run that finds a retired login still at no usage stamps its rows, so an earlier fetch committing after it is held', async () => {
    const first = await workerRun('2026-06-08T09:00:00Z')
    const early = await workerRun('2026-06-08T10:00:00Z')
    const late = await workerRun('2026-06-08T11:00:00Z')
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [], { now: NOW, runId: first, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [], { now: NOW, runId: late, assertions: asserted(['a']) })
    expect((await rows(p)).map((r) => [r.status, r.run_id])).toEqual([['superseded', late]])
    const stale = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '27.00', 'a')], { now: NOW, runId: early, assertions: asserted(['a']) })
    expect(stale.held).toBe(1)
    expect(await live(p)).toEqual([])
  })

  it('11a. a line and a stored row on one row key form one group even with no shared login', async () => {
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'l1')], { now: NOW, assertions: asserted(['l1']) })
    const r = await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '10.00', 'l2')], { now: NOW, assertions: asserted(['l2']) })
    expect(r.held).toBe(1)
    expect(await live(p)).toEqual([['copilot_interactive', 20]])
  })

  it('11b. logins are compared without case', async () => {
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'Alice')], { now: NOW, assertions: asserted(['alice']) })
    await runReconcileEngine(t.db, [cl(p, 'copilot_code_review', '7.00', 'alice')], { now: NOW, assertions: asserted(['ALICE']) })
    expect(await live(p)).toEqual([['copilot_code_review', 7]])
  })

  it('12. two runs over one day at once leave no category live that the later run dropped', async () => {
    const early = await workerRun('2026-06-08T10:00:00Z')
    const late = await workerRun('2026-06-08T11:00:00Z')
    await Promise.all([
      runReconcileEngine(
        t.db,
        [cl(p, 'copilot_interactive', '20.00', 'a'), cl(p, 'copilot_code_review', '7.00', 'a')],
        { now: NOW, runId: early, assertions: asserted(['a']) },
      ),
      runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '25.00', 'a')], { now: NOW, runId: late, assertions: asserted(['a']) }),
    ])
    expect(await live(p)).toEqual([['copilot_interactive', 25]])
  })

  it('13. a retirement stamps its run and computed_at; 16. the engine writes only proposed and superseded', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    const before = await rows(p)
    const run = await workerRun('2026-06-08T11:45:00Z')
    await runReconcileEngine(t.db, [cl(p, 'copilot_interactive', '20.00', 'a')], { now: NOW, runId: run, assertions: asserted(['a']) })
    const after = await rows(p)
    for (const category of ['copilot_code_review', 'copilot_coding_agent']) {
      const was = before.find((x) => x.category === category)!
      const now = after.find((x) => x.category === category)!
      expect(now.status).toBe('superseded')
      expect(now.run_id).toBe(run)
      expect(now.computed_at > was.computed_at).toBe(true)
    }
    const statuses = await t.client<{ status: string }[]>`SELECT DISTINCT status FROM reconciliation_record ORDER BY status`
    expect(statuses.map((s) => s.status)).toEqual(['proposed', 'superseded'])
  })
})

describe('downstream', () => {
  it('14. transform discovery still visits an enterprise whose window holds only superseded rows', async () => {
    await runReconcileEngine(t.db, PAT_DAY(), { now: NOW, assertions: asserted(['a']) })
    await runReconcileEngine(t.db, [], { now: NOW, assertions: asserted(['a']) })
    expect(await live(p)).toEqual([])
    expect(await discoverGithubConsumptionSources(t.db, { startingAt: DAY, endingAt: DAY })).toEqual([sourceForGithubEnterprise(ENT)])
  })
})
