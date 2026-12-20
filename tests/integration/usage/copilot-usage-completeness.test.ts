// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { detectOverEmission } from '../../../server/usage/over-emission-detection'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''
const WINDOW = { startDate: '2026-06-01', endDate: '2026-06-30' }
const DAY = '2026-06-20'

async function copApiUsage(
  grossUsd: string,
  opts: { category?: string; enterpriseRef?: string; status?: string } = {},
): Promise<void> {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId, provider: 'github', enterpriseRef: opts.enterpriseRef ?? 'ent-demo', licenseOrg: 'org-demo',
    periodDate: DAY, category: opts.category ?? 'copilot_interactive', scope: 'teammate', regionId, orgUnitId,
    actualQty: '100', actualUnitType: 'ai-credits', actualUsd: grossUsd,
    otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative',
    indicativeReason: 'copilot-pre-billing', disposition: 'untagged', status: opts.status ?? 'proposed',
  })
}
async function otelCop(conv: string, costUsd: string): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: conv, teammateId, regionId, orgUnitId,
    tool: 'copilot-cli', model: 'gpt', tokenType: 'output', tokens: 1000n, costUsd,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${DAY}T12:00:00.000Z`), sourceRunId: randomUUID(),
  })
}

beforeAll(async () => {
  t = await startTestDb(); process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'cp', displayName: 'CP' }).returning(); regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'cp', code: 'cp-bu', displayName: 'CP', unitType: 'bu', isCostOwningUnit: true }).returning(); orgUnitId = ou!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cp', email: 'cp@x.test', regionId, orgUnitId }).returning(); teammateId = tm!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({ instanceId, principalOid: 'oid-cp', teammateId, projectCodeHash: 'h', rawProjectCode: 'CP', tool: 'copilot-cli', tsStart: new Date('2026-06-01T00:00:00Z'), regionId, orgUnitId })
}, 180_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)
beforeEach(async () => {
  await t.client`DELETE FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
})

describe('Copilot §A usage completeness', () => {
  it('brings across un-enrolled Copilot usage (API gross $34, OTel $19 → $15 unaccounted)', async () => {
    await copApiUsage('34.00')
    await otelCop('cop-enrolled', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await t.client<{ tool: string; cost: string }[]>`
      SELECT tool, cost_usd::text AS cost FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND cost_usd > 0`
    expect(row!.tool).toBe('copilot-cli')
    expect(Number(row!.cost)).toBeCloseTo(15, 2)
  })

  it('v_teammate_usage_daily lanes copilot by category: TWO rows per (teammate, day) — copilot-cli + copilot-agent (mig 0086, D4)', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('14.00', { category: 'copilot_coding_agent' })
    const rows = await t.client<{ tool: string; usd: string; tokens: string | null }[]>`
      SELECT tool, usage_usd::text AS usd, tokens::text AS tokens FROM v_teammate_usage_daily
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date ORDER BY tool`
    expect(rows.map((r) => [r.tool, Number(r.usd)])).toEqual([
      ['copilot-agent', 14],
      ['copilot-cli', 20],
    ])
    for (const r of rows) expect(r.tokens).toBeNull()
  })

  it('the coding agent is a taggable unaccounted row on its own surface, and v_complete_usage counts the day once as a rest-of-day row', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('14.00', { category: 'copilot_coding_agent' })
    await otelCop('cop-div', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const lane = await t.client<{ usd: string }[]>`
      SELECT usage_usd::text AS usd FROM v_teammate_usage_daily
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-agent'`
    expect(lane).toHaveLength(1)
    expect(Number(lane[0]!.usd)).toBe(14)
    const complete = await t.client<{ cost: string; model: string | null; provenance: string; identity_state: string; project_id: string | null }[]>`
      SELECT cost_usd::text AS cost, model, usage_provenance AS provenance, identity_state, project_id::text AS project_id
      FROM v_complete_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
    expect(complete).toHaveLength(1)
    expect(Number(complete[0]!.cost)).toBe(14)
    expect(complete[0]!.model).toBeNull()
    expect(complete[0]!.provenance).toBe('api-reconciled')
    expect(complete[0]!.identity_state).toBe('confirmed')
    expect(complete[0]!.project_id).toBeNull()
  })

  it('a coding-agent day with no unaccounted row is carried by arm 3 and moves to arm 2 when the row is written, never counted twice', async () => {
    await copApiUsage('14.00', { category: 'copilot_coding_agent' })
    const lane = async () =>
      await t.client<{ provenance: string; cost: string }[]>`
        SELECT usage_provenance AS provenance, cost_usd::text AS cost FROM v_complete_usage
        WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
    const before = await lane()
    expect(before.map((r) => [r.provenance, Number(r.cost)])).toEqual([['provider-usage', 14]])
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [uu] = await t.client<{ surface: string; cost: string }[]>`
      SELECT surface, cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
    expect([uu!.surface, Number(uu!.cost)]).toEqual(['coding-agent', 14])
    const after = await lane()
    expect(after.map((r) => [r.provenance, Number(r.cost)])).toEqual([['api-reconciled', 14]])
    const [total] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM v_complete_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
    expect(Number(total!.usd)).toBe(14)
  })

  it('a coding-agent day in a closed month gets no new row, while an open month does', async () => {
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, closed_by, basis, snapshot_version)
      VALUES ('2026-06-01'::date, now(), ${teammateId}::uuid, 'project-homed', 1)`
    try {
      await copApiUsage('14.00', { category: 'copilot_coding_agent' })
      await reconcileUnaccountedUsage(t.db, WINDOW)
      const closed = await t.client<{ n: string }[]>`
        SELECT count(*)::text AS n FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
      expect(Number(closed[0]!.n)).toBe(0)
    } finally {
      await t.client`DELETE FROM reporting_snapshot WHERE period_month = '2026-06-01'::date`
    }
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const open = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
    expect(Number(open[0]!.n)).toBe(1)
  })

  it('a person who has never signed in gets no agent row, and their agent day is counted once by arm 3', async () => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cp-never', email: 'cp-never@x.test', regionId, orgUnitId, signedInAt: null }).returning()
    const never = tm!.id
    try {
      await t.db.insert(schema.reconciliationRecord).values({
        teammateId: never, provider: 'github', enterpriseRef: 'ent-demo', licenseOrg: 'org-demo',
        periodDate: DAY, category: 'copilot_coding_agent', scope: 'teammate', regionId, orgUnitId,
        actualQty: '100', actualUnitType: 'ai-credits', actualUsd: '9.00',
        otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative',
        indicativeReason: 'copilot-pre-billing', disposition: 'untagged', status: 'proposed',
      })
      await reconcileUnaccountedUsage(t.db, { ...WINDOW, teammateId: never })
      const uu = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM unaccounted_usage WHERE teammate_id = ${never}::uuid`
      expect(Number(uu[0]!.n)).toBe(0)
      const rows = await t.client<{ provenance: string; cost: string }[]>`
        SELECT usage_provenance AS provenance, cost_usd::text AS cost FROM v_complete_usage
        WHERE teammate_id = ${never}::uuid AND tool = 'copilot-agent'`
      expect(rows.map((r) => [r.provenance, Number(r.cost)])).toEqual([['provider-usage', 9]])
    } finally {
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${never}::uuid`
      await t.client`DELETE FROM teammate WHERE id = ${never}::uuid`
    }
  })

  it('the coding agent is never OTel-joined: its row keeps its billed amount while copilot-cli reconciles against interactive OTel', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('14.00', { category: 'copilot_coding_agent' })
    await otelCop('cop-e', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await t.client<{ tool: string; surface: string; cost: string }[]>`
      SELECT tool, surface, cost_usd::text AS cost FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date ORDER BY tool`
    expect(rows.map((r) => [r.tool, r.surface, Number(r.cost)])).toEqual([
      ['copilot-agent', 'coding-agent', 14],
      ['copilot-cli', 'interactive', 1],
    ])
  })

  it('splits a Copilot day by surface: interactive is billed less OTel, code review is its whole billed amount, and together they equal the old combined residual', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('7.00', { category: 'copilot_code_review' })
    await otelCop('cop-split', '5.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await t.client<{ surface: string; cost: string }[]>`
      SELECT surface, cost_usd::text AS cost FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' ORDER BY surface`
    expect(rows.map((r) => [r.surface, Number(r.cost)])).toEqual([['code-review', 7], ['interactive', 15]])
    expect(rows.reduce((a, r) => a + Number(r.cost), 0)).toBeCloseTo(20 + 7 - 5, 6)
    const reasons = await t.client<{ surface: string; reason: string | null }[]>`
      SELECT surface, model_gap_reason AS reason FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' ORDER BY surface`
    expect(reasons.map((r) => [r.surface, r.reason])).toEqual([
      ['code-review', 'awaiting-provider-detail'],
      ['interactive', 'awaiting-provider-detail'],
    ])
  })

  it('when OTel exceeds the interactive bill the interactive row is 0 and code review still keeps its billed amount', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('7.00', { category: 'copilot_code_review' })
    await otelCop('cop-over', '25.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await t.client<{ surface: string; cost: string }[]>`
      SELECT surface, cost_usd::text AS cost FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' ORDER BY surface`
    expect(rows.map((r) => [r.surface, Number(r.cost)])).toEqual([['code-review', 7], ['interactive', 0]])
  })

  describe('a surface first written beside a day that was decided before the split', () => {
    let projectId = ''
    beforeAll(async () => {
      const [p] = await t.db.insert(schema.project).values({ code: 'P-SPLIT', codeHash: 'p-split', displayName: 'Split Proj', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
      projectId = p!.id
    })
    const preSplit = async (day: string, flag: boolean, project: string | null) => {
      await t.client`
        INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, project_id, project_basis, activity, tagged_at, pre_surface_split, computed_at)
        VALUES (${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${day}::date, 'copilot-cli', 'interactive', 27, 0, 'api-reconciled',
                ${project}::uuid, ${project ? 'person-tag' : null}, ${project ? 'build' : null}, ${project ? new Date().toISOString() : null}::timestamptz, ${flag}, now())`
    }
    const reviewRow = async (day: string) => {
      const [r] = await t.client<{ project_id: string | null; activity: string | null; basis: string | null; cost: string }[]>`
        SELECT project_id::text AS project_id, activity, project_basis AS basis, cost_usd::text AS cost FROM unaccounted_usage
        WHERE teammate_id = ${teammateId}::uuid AND day = ${day}::date AND tool = 'copilot-cli' AND surface = 'code-review'`
      return r
    }

    it('inherits the tag once, on insert, from a pre-split interactive row, and never from a row written after the split', async () => {
      const seed = async (day: string) => {
        for (const category of ['copilot_interactive', 'copilot_code_review']) {
          await t.db.insert(schema.reconciliationRecord).values({
            teammateId, provider: 'github', enterpriseRef: 'ent-demo', licenseOrg: 'org-demo',
            periodDate: day, category, scope: 'teammate', regionId, orgUnitId,
            actualQty: '100', actualUnitType: 'ai-credits', actualUsd: category === 'copilot_interactive' ? '20.00' : '7.00',
            otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative',
            indicativeReason: 'copilot-pre-billing', disposition: 'untagged', status: 'proposed',
          })
        }
      }
      await seed('2026-06-21')
      await seed('2026-06-22')
      await preSplit('2026-06-21', true, projectId)
      await preSplit('2026-06-22', false, projectId)
      await reconcileUnaccountedUsage(t.db, WINDOW)
      expect(await reviewRow('2026-06-21')).toMatchObject({ project_id: projectId, activity: 'build', basis: 'person-tag', cost: '7.000000' })
      expect(await reviewRow('2026-06-22')).toMatchObject({ project_id: null, activity: null })
      await t.client`UPDATE unaccounted_usage SET project_id = NULL, project_basis = NULL, activity = NULL
        WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-21'::date AND surface = 'interactive'`
      await t.client`UPDATE reconciliation_record SET actual_usd = 8.00 WHERE teammate_id = ${teammateId}::uuid AND period_date = '2026-06-21'::date AND category = 'copilot_code_review'`
      await reconcileUnaccountedUsage(t.db, WINDOW)
      expect(await reviewRow('2026-06-21')).toMatchObject({ project_id: projectId, cost: '8.000000' })
    })
  })

  it('a no-project decision (person-none, nothing else set) on a pre-split day is inherited by the new code-review row', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('7.00', { category: 'copilot_code_review' })
    await t.client`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, project_basis, pre_surface_split, computed_at)
      VALUES (${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${DAY}::date, 'copilot-cli', 'interactive', 20, 0, 'api-reconciled', 'person-none', true, now())`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [r] = await t.client<{ basis: string | null }[]>`
      SELECT project_basis AS basis FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' AND surface = 'code-review'`
    expect(r!.basis).toBe('person-none')
  })

  it('a code-review row whose ledger money disappears is orphaned on its own, an untagged one deleted and a tagged one zeroed, while the interactive row stays', async () => {
    const [proj] = await t.db.insert(schema.project).values({ code: 'P-ORPHAN-CR', codeHash: 'p-orphan-cr', displayName: 'Orphan CR', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('7.00', { category: 'copilot_code_review' })
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const surfaces = async () =>
      (await t.client<{ surface: string; cost: string; project: string | null }[]>`
        SELECT surface, cost_usd::text AS cost, project_id::text AS project FROM unaccounted_usage
        WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' ORDER BY surface`)
    expect((await surfaces()).map((r) => [r.surface, Number(r.cost)])).toEqual([['code-review', 7], ['interactive', 20]])
    await t.client`UPDATE reconciliation_record SET status = 'rejected' WHERE teammate_id = ${teammateId}::uuid AND category = 'copilot_code_review'`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect((await surfaces()).map((r) => [r.surface, Number(r.cost)])).toEqual([['interactive', 20]])

    await t.client`UPDATE reconciliation_record SET status = 'proposed' WHERE teammate_id = ${teammateId}::uuid AND category = 'copilot_code_review'`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    await t.client`UPDATE unaccounted_usage SET project_id = ${proj!.id}::uuid, project_basis = 'person-tag', tagged_at = now()
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
    await t.client`UPDATE reconciliation_record SET status = 'rejected' WHERE teammate_id = ${teammateId}::uuid AND category = 'copilot_code_review'`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect((await surfaces()).map((r) => [r.surface, Number(r.cost), r.project])).toEqual([['code-review', 0, proj!.id], ['interactive', 20, null]])
  })

  it('a retired (superseded) surface zeroes its residual with the decision kept: a tag, and a no-project (person-none) choice alike', async () => {
    const [proj] = await t.db.insert(schema.project).values({ code: 'P-RETIRED-CR', codeHash: 'p-retired-cr', displayName: 'Retired CR', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    const surfaces = async () =>
      (await t.client<{ surface: string; cost: string; project: string | null; basis: string | null }[]>`
        SELECT surface, cost_usd::text AS cost, project_id::text AS project, project_basis AS basis FROM unaccounted_usage
        WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli' ORDER BY surface`)
    for (const decision of ['tag', 'person-none'] as const) {
      await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
      await copApiUsage('20.00', { category: 'copilot_interactive' })
      await copApiUsage('7.00', { category: 'copilot_code_review' })
      await reconcileUnaccountedUsage(t.db, WINDOW)
      if (decision === 'tag') {
        await t.client`UPDATE unaccounted_usage SET project_id = ${proj!.id}::uuid, project_basis = 'person-tag', tagged_at = now()
          WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
      } else {
        await t.client`UPDATE unaccounted_usage SET project_basis = 'person-none'
          WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
      }
      await t.client`UPDATE reconciliation_record SET status = 'superseded' WHERE teammate_id = ${teammateId}::uuid AND category = 'copilot_code_review'`
      await reconcileUnaccountedUsage(t.db, WINDOW)
      const rows = await surfaces()
      expect(rows.map((r) => [r.surface, Number(r.cost), r.project])).toEqual([
        ['code-review', 0, decision === 'tag' ? proj!.id : null],
        ['interactive', 20, null],
      ])
      expect(rows[0]!.basis).toBe(decision === 'tag' ? 'person-tag' : 'person-none')
    }
  })

  it('the surface view adds back to v_teammate_usage_daily for every GitHub tool and day', async () => {
    await copApiUsage('20.00', { category: 'copilot_interactive' })
    await copApiUsage('7.00', { category: 'copilot_code_review' })
    await copApiUsage('14.00', { category: 'copilot_coding_agent' })
    await copApiUsage('99.00', { category: 'copilot_interactive', status: 'superseded' })
    const diff = await t.client<{ tool: string; day: string; surfaces: string; daily: string }[]>`
      SELECT COALESCE(s.tool, d.tool) AS tool, COALESCE(s.day, d.day)::text AS day, s.usd::text AS surfaces, d.usd::text AS daily
        FROM (SELECT teammate_id, day, tool, SUM(usage_usd) AS usd FROM v_copilot_surface_daily GROUP BY 1, 2, 3) s
        FULL JOIN (SELECT teammate_id, day, tool, SUM(usage_usd) AS usd FROM v_teammate_usage_daily WHERE tool IN ('copilot-cli', 'copilot-agent') GROUP BY 1, 2, 3) d
          ON d.teammate_id = s.teammate_id AND d.day = s.day AND d.tool = s.tool
       WHERE COALESCE(s.teammate_id, d.teammate_id) = ${teammateId}::uuid
         AND s.usd IS DISTINCT FROM d.usd`
    expect(diff).toEqual([])
    const per = await t.client<{ tool: string; surface: string; usd: string }[]>`
      SELECT tool, surface, usage_usd::text AS usd FROM v_copilot_surface_daily WHERE teammate_id = ${teammateId}::uuid ORDER BY tool, surface`
    expect(per.map((r) => [r.tool, r.surface, Number(r.usd)])).toEqual([
      ['copilot-agent', 'coding-agent', 14],
      ['copilot-cli', 'code-review', 7],
      ['copilot-cli', 'interactive', 20],
    ])
  })

  it('coding-agent usage never corroborates interactive OTel (over-emission joins per lane; agent lane is never OTel-joined)', async () => {
    await copApiUsage('50.00', { category: 'copilot_interactive' })
    await copApiUsage('500.00', { category: 'copilot_coding_agent' })
    await otelCop('cop-big', '500.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(1)
    const [flag] = await t.client<{ tool: string; over: string }[]>`
      SELECT tool, over_usd::text AS over FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND over_usd > 0`
    expect(flag!.tool).toBe('copilot-cli')
    expect(Number(flag!.over)).toBeCloseTo(450, 2)
  })

  it('flags a material Copilot over-emission (API $50, OTel $500 → $450 uncorroborated)', async () => {
    await copApiUsage('50.00')
    await otelCop('cop-big', '450.00')
    await otelCop('cop-small', '50.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(1)
    expect(res.totalOverUsd).toBeCloseTo(450, 2)
    const [flag] = await t.client<{ tool: string }[]>`SELECT tool FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND over_usd > 0`
    expect(flag!.tool).toBe('copilot-cli')
  })

  it('does NOT flag Copilot OTel when there is no reconciliation usage (org not onboarded — absence ≠ forgery)', async () => {
    await otelCop('cop-noapi', '300.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(0)
  })

  it('sources Copilot usage from reconciliation_record, NOT actual_spend (no double-count with the §B bill)', async () => {
    await t.db.insert(schema.actualSpend).values({ teammateId, date: DAY, tool: 'copilot-cli', inputTokens: 0n, outputTokens: 0n, costUsd: '999.00', source: 'copilot-overage' })
    await copApiUsage('34.00')
    await otelCop('cop-x', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await t.client<{ cost: string }[]>`
      SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli'`
    expect(Number(row!.cost)).toBeCloseTo(15, 2)
  })

  it('sums Copilot usage across enterprises (a login holding seats in two enterprises), not a duplicate', async () => {
    await copApiUsage('20.00', { enterpriseRef: 'ent-a' })
    await copApiUsage('14.00', { enterpriseRef: 'ent-b' })
    await otelCop('cop-e', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await t.client<{ cost: string }[]>`
      SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
    expect(Number(row!.cost)).toBeCloseTo(15, 2)
  })

  it('reads the LIVE reconciliation row across the lifecycle (applied beats coexisting proposed; superseded/rejected ignored)', async () => {
    await copApiUsage('34.00', { category: 'copilot_interactive', status: 'applied' })
    await copApiUsage('99.00', { category: 'copilot_interactive', status: 'proposed' })
    await copApiUsage('500.00', { category: 'copilot_coding_agent', status: 'superseded' })
    await copApiUsage('999.00', { category: 'copilot_coding_agent', status: 'rejected' })
    await otelCop('cop-e', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await t.client<{ cost: string }[]>`
      SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
    expect(Number(row!.cost)).toBeCloseTo(15, 2)
  })

  it('reconciles DOWN: deletes an UNTAGGED orphan, zero-preserves a TAGGED orphan, keeps live rows', async () => {
    const [proj] = await t.db.insert(schema.project).values({ code: 'P-ORPHAN', codeHash: 'p-orphan', displayName: 'Orphan Proj', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    await t.client`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, computed_at)
      VALUES (${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, '2026-06-15'::date, 'copilot-cli', 307.84, 0, 'api-reconciled', now())`
    await t.client`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id, activity, tagged_at, computed_at)
      VALUES (${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, '2026-06-16'::date, 'copilot-cli', 200.00, 0, 'api-reconciled', ${proj!.id}::uuid, 'build', now(), now())`
    await copApiUsage('34.00')
    await otelCop('cop-live', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const untagged = await t.client<{ cost: string }[]>`SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-15'::date AND tool = 'copilot-cli'`
    expect(untagged).toHaveLength(0)
    const [tagged] = await t.client<{ cost: string; project: string | null }[]>`SELECT cost_usd::text AS cost, project_id::text AS project FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-16'::date AND tool = 'copilot-cli'`
    expect(Number(tagged!.cost)).toBe(0)
    expect(tagged!.project).toBe(proj!.id)
    const [live] = await t.client<{ cost: string }[]>`SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND tool = 'copilot-cli'`
    expect(Number(live!.cost)).toBeCloseTo(15, 2)
    const queued = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
    expect(Number(queued[0]!.n), 'the orphan DELETE did not enqueue a rollup refresh').toBe(1)
  })

  it('reconciles Claude and Copilot independently in the same window', async () => {
    await t.db.insert(schema.actualSpend).values({ teammateId, date: DAY, tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd: '34.00', source: 'api' })
    await t.db.insert(schema.attributionRecord).values({
      instanceId, claudeSessionId: 'claude-sess', teammateId, regionId, orgUnitId, tool: 'claude-code',
      model: 'opus', tokenType: 'output', tokens: 1000n, costUsd: '19.00', fidelityTier: 'tier-1',
      costBasis: 'estimated', tsEvent: new Date(`${DAY}T12:00:00Z`), sourceRunId: randomUUID(),
    })
    await copApiUsage('20.00')
    await otelCop('cop-sess', '5.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await t.client<{ tool: string; cost: string }[]>`
      SELECT tool, cost_usd::text AS cost FROM unaccounted_usage
      WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date AND cost_usd > 0 ORDER BY tool`
    expect(rows.map((r) => [r.tool, Number(r.cost)])).toEqual([['claude-code', 15], ['copilot-cli', 15]])
  })
})
