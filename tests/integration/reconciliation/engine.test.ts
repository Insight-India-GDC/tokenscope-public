// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReconcileEngine } from '../../../server/reconciliation/engine'
import type { ReconciledLine } from '../../../server/reconciliation/types'

let t: TestDb
let teammateId = ''
const NOW = new Date('2026-06-08T12:00:00.000Z')

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac-re', 'APAC')`
  const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-re'`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
    VALUES (gen_random_uuid(), ${region!.id}, 'apac.re', 're-bu', 'RE BU', 'bu')`
  const [org] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 're-bu'`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
    VALUES (gen_random_uuid(), 'oid-re', 're@example.com', ${region!.id}, ${org!.id})`
  const [tm] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-re'`
  teammateId = tm!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM reconciliation_record`
  await t.client`DELETE FROM attribution_record`
})

function line(over: Partial<ReconciledLine> = {}): ReconciledLine {
  return {
    provider: 'anthropic',
    enterpriseRef: 'org-re',
    licenseOrg: null,
    periodDate: '2026-06-08',
    subject: { kind: 'teammate', teammateId },
    category: 'model_tokens',
    unit: { quantity: 1000, unitType: 'tokens' },
    rateUsdPerUnit: '0',
    amountUsd: '5.00',
    spendClass: 'estimated',
    raw: { test: true },
    ...over,
  }
}

async function count(): Promise<number> {
  const [r] = await t.client<{ c: string }[]>`SELECT COUNT(*)::text AS c FROM reconciliation_record`
  return Number(r!.c)
}

describe('runReconcileEngine (DB path)', () => {
  it('an unchanged line is not rewritten; a changed payload or amount is', async () => {
    const version = async () => {
      const [r] = await t.client<{ v: string }[]>`
        SELECT ctid::text || ':' || xmin::text || ':' || computed_at::text AS v FROM reconciliation_record`
      return r!.v
    }
    await runReconcileEngine(t.db, [line()], { now: NOW })
    const first = await version()
    await runReconcileEngine(t.db, [line()], { now: NOW })
    expect(await version()).toBe(first)

    await runReconcileEngine(t.db, [line({ raw: { test: true, models: ['a'] } })], { now: NOW })
    const second = await version()
    expect(second).not.toBe(first)

    await runReconcileEngine(t.db, [line({ raw: { test: true, models: ['a'] }, amountUsd: '6.00' })], { now: NOW })
    expect(await version()).not.toBe(second)
    expect(await count()).toBe(1)
  })

  it('writes one proposed row and re-pull is idempotent (ON CONFLICT infers the partial index)', async () => {
    const r1 = await runReconcileEngine(t.db, [line()], { now: NOW })
    expect(r1.recordsWritten).toBe(1)
    expect(r1.over).toBe(1)
    expect(await count()).toBe(1)

    const [row] = await t.client<{ status: string; disposition: string; delta_usd: string }[]>`
      SELECT status, disposition, delta_usd::text AS delta_usd FROM reconciliation_record`
    expect(row!.status).toBe('proposed')
    expect(row!.disposition).toBe('no_install')
    expect(Number(row!.delta_usd)).toBeCloseTo(5, 6)

    const r2 = await runReconcileEngine(t.db, [line({ amountUsd: '7.50' })], { now: NOW })
    expect(r2.recordsWritten).toBe(1)
    expect(await count()).toBe(1)
    const [row2] = await t.client<{ delta_usd: string }[]>`
      SELECT delta_usd::text AS delta_usd FROM reconciliation_record`
    expect(Number(row2!.delta_usd)).toBeCloseTo(7.5, 6)
  })

  it('rejects a non-finite amount instead of writing NaN', async () => {
    const r = await runReconcileEngine(t.db, [line({ amountUsd: 'not-a-number' })], { now: NOW })
    expect(r.skippedInvalid).toBe(1)
    expect(r.recordsWritten).toBe(0)
    expect(await count()).toBe(0)
  })

  it('v_effective_spend counts only applied rows; v_finance_reportable_spend gates indicative', async () => {
    await runReconcileEngine(t.db, [line()], { now: NOW })
    const proposedInView = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM v_effective_spend WHERE source = 'reconciliation'`
    expect(Number(proposedInView[0]!.c)).toBe(0)

    await t.client`UPDATE reconciliation_record SET status = 'applied', applied_at = now()`
    const appliedInEffective = await t.client<{ c: string; sc: string }[]>`
      SELECT COUNT(*)::text AS c, MAX(spend_class) AS sc FROM v_effective_spend WHERE source = 'reconciliation'`
    expect(Number(appliedInEffective[0]!.c)).toBe(1)
    expect(appliedInEffective[0]!.sc).toBe('estimated')
    const inFinance = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM v_finance_reportable_spend WHERE source = 'reconciliation'`
    expect(Number(inFinance[0]!.c)).toBe(1)
  })

  it('holds indicative spend OUT of v_finance_reportable_spend', async () => {
    await runReconcileEngine(t.db, [line({ spendClass: 'indicative', indicativeReason: 'personal-subscription' })], {
      now: NOW,
    })
    await t.client`UPDATE reconciliation_record SET status = 'applied', applied_at = now()`
    const effective = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM v_effective_spend WHERE source = 'reconciliation'`
    const finance = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM v_finance_reportable_spend WHERE source = 'reconciliation'`
    expect(Number(effective[0]!.c)).toBe(1)
    expect(Number(finance[0]!.c)).toBe(0)
  })

  it('reconciles the ai-credits branch and stores the native unit', async () => {
    const r = await runReconcileEngine(
      t.db,
      [
        line({
          provider: 'github',
          category: 'copilot_interactive',
          unit: { quantity: 9, unitType: 'ai-credits' },
          rateUsdPerUnit: '0.01',
          amountUsd: '0.09',
        }),
      ],
      { now: NOW },
    )
    expect(r.recordsWritten).toBe(1)
    const [row] = await t.client<{ unit: string; qty: string }[]>`
      SELECT actual_unit_type AS unit, actual_qty::text AS qty FROM reconciliation_record`
    expect(row!.unit).toBe('ai-credits')
    expect(Number(row!.qty)).toBeCloseTo(9, 6)
  })

  it('rejects an ai-credits line with a non-finite rate', async () => {
    const r = await runReconcileEngine(
      t.db,
      [line({ category: 'copilot_interactive', unit: { quantity: 9, unitType: 'ai-credits' }, rateUsdPerUnit: '', amountUsd: '0.09' })],
      { now: NOW },
    )
    expect(r.skippedInvalid).toBe(1)
    expect(await count()).toBe(0)
  })

  it('rejects an empty amount (guard and ::numeric bind agree)', async () => {
    const r = await runReconcileEngine(t.db, [line({ amountUsd: '' })], { now: NOW })
    expect(r.skippedInvalid).toBe(1)
    expect(await count()).toBe(0)
  })

  it('credit lane reconciles against telemetry-only OTel rows (engine credit operand)', async () => {
    const ts = '2026-06-08T12:00:00.000Z'
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (gen_random_uuid(), 'CP-1', 'h-cp-1', 'CP', 'billable', ${d!.rid}, ${d!.oid})`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0901111-1111-1111-1111-111111111111', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-1', 'CP-1',
              'copilot-cli', 'h-cp', ${ts}, ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0901111-1111-1111-1111-111111111111', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              9, 'tier-3', 'telemetry-only', ${ts})`

    const r = await runReconcileEngine(
      t.db,
      [
        line({
          provider: 'github',
          category: 'copilot_interactive',
          unit: { quantity: 12, unitType: 'ai-credits' },
          rateUsdPerUnit: '0.01',
          amountUsd: '0.12',
        }),
      ],
      { now: NOW },
    )
    expect(r.recordsWritten).toBe(1)
    const [row] = await t.client<{ disposition: string; delta: string }[]>`
      SELECT disposition, delta_usd::text AS delta FROM reconciliation_record
      WHERE scope = 'teammate' AND category = 'copilot_interactive'`
    expect(row!.disposition).toBe('untagged')
    expect(Number(row!.delta)).toBeCloseTo(0.03, 6)
  })

  it('the credit operand counts exactly the UTC day: its first and last instant in, one instant either side out', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (gen_random_uuid(), 'CP-2', 'h-cp-2', 'CP2', 'billable', ${d!.rid}, ${d!.oid})`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-4222-8222-222222222222', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-2', 'CP-2',
              'copilot-cli', 'h-cp2', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    const rows: Array<[string, number]> = [
      ['2026-06-07T23:59:59.999999Z', 16],
      ['2026-06-08T00:00:00.000Z', 1],
      ['2026-06-08T23:59:59.999999Z', 2],
      ['2026-06-09T00:00:00.000Z', 32],
    ]
    for (const [ts, credits] of rows) {
      await t.client`
        INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
           credit_qty, fidelity_tier, cost_basis, ts_event)
        VALUES ('c0902222-2222-4222-8222-222222222222', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
                ${credits}, 'tier-3', 'telemetry-only', ${ts})`
    }

    await runReconcileEngine(
      t.db,
      [
        line({
          provider: 'github',
          category: 'copilot_interactive',
          unit: { quantity: 12, unitType: 'ai-credits' },
          rateUsdPerUnit: '0.01',
          amountUsd: '0.12',
        }),
      ],
      { now: NOW },
    )
    const [row] = await t.client<{ delta: string }[]>`
      SELECT delta_usd::text AS delta FROM reconciliation_record
      WHERE scope = 'teammate' AND category = 'copilot_interactive'`
    expect(Number(row!.delta)).toBeCloseTo((12 - (1 + 2)) * 0.01, 6)
  })

  it('a within-epsilon match is counted and writes no reconciliation_record', async () => {
    const r = await runReconcileEngine(t.db, [line({ amountUsd: '0.005' })], { now: NOW })
    expect(r.matched).toBe(1)
    expect(r.recordsWritten).toBe(0)
    expect(await count()).toBe(0)
  })

  it('after a surface split, a day whose interactive equals OTel leaves one interactive row at interactive only, plus the code-review row', async () => {
    const ts = '2026-06-08T12:00:00.000Z'
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-222222222222', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-s', 'CP-S', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-222222222222', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              10, 'tier-3', 'telemetry-only', ${ts})`
    const combined = line({
      provider: 'github',
      category: 'copilot_interactive',
      unit: { quantity: 15, unitType: 'ai-credits' },
      rateUsdPerUnit: '0.01',
      amountUsd: '0.15',
      surfaces: ['interactive'],
    })
    await runReconcileEngine(t.db, [combined], { now: NOW })
    const [before] = await t.client<{ usd: string; disposition: string }[]>`
      SELECT actual_usd::text AS usd, disposition FROM reconciliation_record WHERE category = 'copilot_interactive'`
    expect(Number(before!.usd)).toBeCloseTo(0.15, 6)
    expect(before!.disposition).toBe('untagged')

    const split = [
      line({
        provider: 'github',
        category: 'copilot_interactive',
        unit: { quantity: 10, unitType: 'ai-credits' },
        rateUsdPerUnit: '0.01',
        amountUsd: '0.10',
        surfaces: ['interactive'],
      }),
      line({
        provider: 'github',
        category: 'copilot_code_review',
        unit: { quantity: 5, unitType: 'ai-credits' },
        rateUsdPerUnit: '0.01',
        amountUsd: '0.05',
        surfaces: ['code-review'],
      }),
    ]
    await runReconcileEngine(t.db, split, { now: NOW })
    const rows = await t.client<{ category: string; usd: string; disposition: string; surfaces: string[] | null }[]>`
      SELECT category, actual_usd::text AS usd, disposition, surfaces FROM reconciliation_record
      WHERE status = 'proposed' ORDER BY category`
    expect(rows).toHaveLength(2)
    expect(rows[0]!.category).toBe('copilot_code_review')
    expect(Number(rows[0]!.usd)).toBeCloseTo(0.05, 6)
    expect(rows[0]!.surfaces).toEqual(['code-review'])
    expect(rows[1]!.category).toBe('copilot_interactive')
    expect(Number(rows[1]!.usd)).toBeCloseTo(0.1, 6)
    expect(rows[1]!.disposition).toBe('matched')
    expect(rows[1]!.surfaces).toEqual(['interactive'])
  })
})

describe('runReconcileEngine: Copilot surface split transitions', () => {
  const credits = (category: string, usd: string, raw: unknown, over: Partial<ReconciledLine> = {}) =>
    line({
      provider: 'github',
      category: category as ReconciledLine['category'],
      unit: { quantity: Number(usd) * 100, unitType: 'ai-credits' },
      rateUsdPerUnit: '0.01',
      amountUsd: usd,
      raw,
      ...over,
    })
  const live = () => t.client<{ category: string; usd: string; status: string }[]>`
    SELECT category, actual_usd::text AS usd, status FROM reconciliation_record WHERE status <> 'superseded' ORDER BY category`

  it('a pre-split day that was all code review leaves only the code-review row, not the old combined row beside it', async () => {
    await runReconcileEngine(t.db, [credits('copilot_interactive', '0.40', { login: 'a', category: 'copilot_interactive', items: [{ sku: 'a' }] })], { now: NOW })
    await runReconcileEngine(t.db, [credits('copilot_code_review', '0.40', { login: 'a', category: 'copilot_code_review', items: [{ sku: 'a' }] })], { now: NOW })
    const rows = await live()
    expect(rows.map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_code_review', 0.4]])
  })

  it('a pre-split day of two logins on one teammate (array of envelopes) is retired when both logins are fetched whole, and kept when one is not', async () => {
    const env = (login: string) => ({ login, category: 'copilot_interactive', items: [{ sku: login }] })
    const both = { enterpriseRef: 'org-re', asserted: new Map([['2026-06-08', new Set(['a', 'b'])]]), failed: 0 }
    const onlyA = { enterpriseRef: 'org-re', asserted: new Map([['2026-06-08', new Set(['a'])]]), failed: 1 }
    await runReconcileEngine(t.db, [credits('copilot_interactive', '0.20', env('a')), credits('copilot_interactive', '0.20', env('b'))], { now: NOW })
    const [arr] = await t.client<{ is_array: boolean }[]>`
      SELECT jsonb_typeof(raw) = 'array' AS is_array FROM reconciliation_record WHERE category = 'copilot_interactive'`
    expect(arr!.is_array).toBe(true)
    const review = [credits('copilot_code_review', '0.40', { login: 'a', category: 'copilot_code_review', items: [{ sku: 'a' }] })]
    await runReconcileEngine(t.db, review, { now: NOW, assertions: onlyA })
    expect((await live()).map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_interactive', 0.4]])
    await runReconcileEngine(t.db, review, { now: NOW, assertions: both })
    expect((await live()).map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_code_review', 0.4]])
  })

  it('a two-login App-mode row keeps its labels in the surface view, and an App-mode array is not retired', async () => {
    const rec = (login: string, used: Record<string, boolean>) => ({ login, record: { ...used } })
    await runReconcileEngine(t.db, [
      credits('copilot_interactive', '0.20', rec('a', { used_copilot_code_review_passive: true }), { surfaces: ['code-review'] }),
      credits('copilot_interactive', '0.20', rec('b', { used_cli: true }), { surfaces: ['interactive'] }),
    ], { now: NOW })
    await runReconcileEngine(t.db, [credits('copilot_code_review', '0.10', { category: 'copilot_code_review', items: [] })], { now: NOW })
    const rows = await t.client<{ surface: string; used: string[] | null }[]>`
      SELECT surface, surfaces_used AS used FROM v_copilot_surface_daily WHERE teammate_id = ${teammateId}::uuid AND surface = 'interactive'`
    expect(rows[0]!.used).toEqual(['interactive', 'code-review'])
    expect((await live()).map((r) => r.category)).toEqual(['copilot_code_review', 'copilot_interactive'])
  })

  it('a CLI / IDE amount that matches telemetry on its first pull is stored, so the surface view lists it beside code review', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-222222222224', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-s', 'CP-S', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-222222222224', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              15, 'tier-3', 'telemetry-only', '2026-06-08T12:00:00.000Z')`
    await runReconcileEngine(t.db, [
      credits('copilot_interactive', '0.15', { category: 'copilot_interactive', items: [{ sku: 'a' }] }, { surfaces: ['interactive'] }),
      credits('copilot_code_review', '0.05', { category: 'copilot_code_review', items: [{ sku: 'b' }] }, { surfaces: ['code-review'] }),
    ], { now: NOW })
    const rows = await t.client<{ surface: string; usd: string }[]>`
      SELECT surface, usage_usd::text AS usd FROM v_copilot_surface_daily WHERE teammate_id = ${teammateId}::uuid ORDER BY surface`
    expect(rows.map((r) => [r.surface, Number(r.usd)])).toEqual([['code-review', 0.05], ['interactive', 0.15]])
  })

  it('a matched CLI / IDE amount under a cent is stored on its first pull, and an idle second run writes and counts nothing', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-222222222225', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-s', 'CP-S', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-222222222225', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              0.5, 'tier-3', 'telemetry-only', '2026-06-08T12:00:00.000Z')`
    const lines = [credits('copilot_interactive', '0.005', { category: 'copilot_interactive', items: [{ sku: 'a' }] }, { surfaces: ['interactive'] })]
    const first = await runReconcileEngine(t.db, lines, { now: NOW })
    expect(first.recordsWritten).toBe(1)
    expect((await live()).map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_interactive', 0.005]])
    const [before] = await t.client<{ computed_at: string }[]>`SELECT computed_at::text AS computed_at FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
    const second = await runReconcileEngine(t.db, lines, { now: NOW })
    expect(second.recordsWritten).toBe(0)
    const [after] = await t.client<{ computed_at: string }[]>`SELECT computed_at::text AS computed_at FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
    expect(after!.computed_at).toBe(before!.computed_at)
  })

  it('an App-mode interactive row is replaced by a full PAT day for the same login, and a code-review line naming no login leaves it', async () => {
    await runReconcileEngine(t.db, [credits('copilot_interactive', '0.40', { login: 'a', record: { used_cli: true } })], { now: NOW })
    await runReconcileEngine(t.db, [credits('copilot_code_review', '0.10', { category: 'copilot_code_review', items: [] })], { now: NOW })
    expect((await live()).map((r) => r.category)).toEqual(['copilot_code_review', 'copilot_interactive'])
    await runReconcileEngine(t.db, [
      credits('copilot_interactive', '0.25', { login: 'a', category: 'copilot_interactive', items: [{ sku: 'i' }] }),
      credits('copilot_code_review', '0.15', { login: 'a', category: 'copilot_code_review', items: [{ sku: 'r' }] }),
    ], { now: NOW })
    expect((await live()).map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_code_review', 0.15], ['copilot_interactive', 0.25]])
  })

  it('an unchanged matched amount still refreshes the licence organisation', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-222222222226', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-s', 'CP-S', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-222222222226', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              15, 'tier-3', 'telemetry-only', '2026-06-08T12:00:00.000Z')`
    const at = (org: string) => [credits('copilot_interactive', '0.15', { category: 'copilot_interactive', items: [{ sku: 'a' }] }, { surfaces: ['interactive'], licenseOrg: org })]
    await runReconcileEngine(t.db, at('org-old'), { now: NOW })
    const second = await runReconcileEngine(t.db, at('org-new'), { now: NOW })
    expect(second.recordsWritten).toBe(1)
    const [row] = await t.client<{ license_org: string }[]>`SELECT license_org FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid AND status = 'proposed'`
    expect(row!.license_org).toBe('org-new')
  })

  it('a code-review amount under a cent is stored, not dropped as matched', async () => {
    await runReconcileEngine(t.db, [credits('copilot_code_review', '0.005', { category: 'copilot_code_review', items: [] })], { now: NOW })
    const rows = await live()
    expect(rows.map((r) => [r.category, Number(r.usd)])).toEqual([['copilot_code_review', 0.005]])
  })

  it('a proposed row that becomes matched takes the new quantity and provider payload with its new amount', async () => {
    const [d] = await t.client<{ rid: string; oid: string }[]>`
      SELECT region_id::text AS rid, org_unit_id::text AS oid FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('c0902222-2222-2222-2222-222222222223', 'oid-re', 're@example.com', ${teammateId}, 'h-cp-s', 'CP-S', 'copilot-cli', '2026-06-07T00:00:00.000Z', ${d!.rid}, ${d!.oid}, ${d!.oid})`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         credit_qty, fidelity_tier, cost_basis, ts_event)
      VALUES ('c0902222-2222-2222-2222-222222222223', ${teammateId}, ${d!.rid}, ${d!.oid}, 'copilot-cli', 'gpt', 'input', 0, 0,
              10, 'tier-3', 'telemetry-only', '2026-06-08T12:00:00.000Z')`
    await runReconcileEngine(t.db, [credits('copilot_interactive', '0.15', { category: 'copilot_interactive', items: [{ sku: 'old' }] })], { now: NOW })
    await runReconcileEngine(t.db, [credits('copilot_interactive', '0.10', { category: 'copilot_interactive', items: [{ sku: 'new' }] })], { now: NOW })
    const [row] = await t.client<{ qty: string; raw: { items: { sku: string }[] }; disposition: string }[]>`
      SELECT actual_qty::text AS qty, raw, disposition FROM reconciliation_record WHERE category = 'copilot_interactive'`
    expect(row!.disposition).toBe('matched')
    expect(Number(row!.qty)).toBeCloseTo(10, 6)
    expect(row!.raw.items[0]!.sku).toBe('new')
  })
})

describe('runReconcileEngine: the stamped cost-owning unit is the Business Unit (#450)', () => {
  it('stamps the nearest cost-owning ancestor, not the team node; NULL when there is none', async () => {
    const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-re'`
    const [bu] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (gen_random_uuid(), ${region!.id}, 'apac.bu450', 'bu-450', 'BU 450', 'bu', TRUE)
      RETURNING id::text AS id`
    const [team] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
      VALUES (gen_random_uuid(), ${region!.id}, 'apac.bu450.team', 'team-450', 'Team 450', 'team')
      RETURNING id::text AS id`
    const [inTeam] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES (gen_random_uuid(), 'oid-450', 'team450@example.com', ${region!.id}, ${team!.id})
      RETURNING id::text AS id`

    await runReconcileEngine(t.db, [
      line({ subject: { kind: 'teammate', teammateId: inTeam!.id } }),
      line({ subject: { kind: 'teammate', teammateId } }),
    ], { now: NOW })

    const rows = await t.client<{ teammate_id: string; org_unit_id: string; cou: string | null }[]>`
      SELECT teammate_id::text AS teammate_id, org_unit_id::text AS org_unit_id, cost_owning_unit_id::text AS cou
      FROM reconciliation_record`
    const team450 = rows.find((r) => r.teammate_id === inTeam!.id)!
    expect(team450.org_unit_id).toBe(team!.id)
    expect(team450.cou).toBe(bu!.id)
    expect(rows.find((r) => r.teammate_id === teammateId)!.cou).toBeNull()
  })
})

describe('migration 0169: existing rows gain their Business Unit (#450)', () => {
  it('moves teammate rows to their unit Business Unit or NULL, leaves org rows, queues GitHub teammates', async () => {
    const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-re'`
    const [bu] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (gen_random_uuid(), ${region!.id}, 'apac.bu0169', 'bu-0169', 'BU 0169', 'bu', TRUE)
      RETURNING id::text AS id`
    const [team] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
      VALUES (gen_random_uuid(), ${region!.id}, 'apac.bu0169.team', 'team-0169', 'Team 0169', 'team')
      RETURNING id::text AS id`
    const [inTeam] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES (gen_random_uuid(), 'oid-0169', 'team0169@example.com', ${region!.id}, ${team!.id})
      RETURNING id::text AS id`
    const [noBu] = await t.client<{ id: string }[]>`SELECT org_unit_id::text AS id FROM teammate WHERE id = ${teammateId}::uuid`
    await t.client`DELETE FROM usage_rollup_refresh`

    const seed = (provider: string, tm: string | null, ou: string | null, cou: string | null, scope: string) => t.client`
      INSERT INTO reconciliation_record (provider, enterprise_ref, period_date, category, scope, teammate_id, region_id,
        org_unit_id, cost_owning_unit_id, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      VALUES (${provider}, 'ent-0169', '2026-06-01', 'copilot_interactive', ${scope}, ${tm}::uuid, ${region!.id}::uuid,
        ${ou}::uuid, ${cou}::uuid, 1, 0, 1, 'billed', 'no_install', 'applied')`
    await seed('github', inTeam!.id, team!.id, team!.id, 'teammate')
    await seed('anthropic', teammateId, noBu!.id, noBu!.id, 'teammate')
    await seed('github', null, null, team!.id, 'org')

    await t.client.unsafe(readFileSync(
      join(process.cwd(), 'drizzle', 'migrations', '0169_reconciliation_record_business_unit.sql'), 'utf8'))

    const rows = await t.client<{ scope: string; teammate_id: string | null; cou: string | null }[]>`
      SELECT scope, teammate_id::text AS teammate_id, cost_owning_unit_id::text AS cou FROM reconciliation_record`
    expect(rows.find((r) => r.teammate_id === inTeam!.id)!.cou).toBe(bu!.id)
    expect(rows.find((r) => r.teammate_id === teammateId)!.cou).toBeNull()
    expect(rows.find((r) => r.scope === 'org')!.cou).toBe(team!.id)
    const queued = await t.client<{ teammate_id: string }[]>`SELECT teammate_id::text AS teammate_id FROM usage_rollup_refresh`
    expect(queued.map((q) => q.teammate_id)).toEqual([inTeam!.id])
  })
})
