// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { fetchRateLines, fetchRateLinesDuring } from '../../../server/usage/insights'

let t: TestDb

const REGION_A = '9a1e0000-0000-4000-8000-000000112301'
const REGION_B = '9a1e0000-0000-4000-8000-000000112302'
const REGION_C = '9a1e0000-0000-4000-8000-000000112303'
const OU_A_ROOT = '9a1e0000-0000-4000-8000-000000112311'
const OU_A_BU = '9a1e0000-0000-4000-8000-000000112312'
const OU_A_TEAM = '9a1e0000-0000-4000-8000-000000112313'
const OU_B = '9a1e0000-0000-4000-8000-000000112314'
const OU_C = '9a1e0000-0000-4000-8000-000000112315'
const IN_BU = '9a1e0000-0000-4000-8000-000000112321'
const IN_A = '9a1e0000-0000-4000-8000-000000112322'
const IN_B = '9a1e0000-0000-4000-8000-000000112323'
const IN_C = '9a1e0000-0000-4000-8000-000000112324'
const CARD_A = '9a1e0000-0000-4000-8000-000000112331'
const CARD_B = '9a1e0000-0000-4000-8000-000000112332'
const CARD_BU = '9a1e0000-0000-4000-8000-000000112333'

const PRICE_A = 11.11
const PRICE_B = 22.22
const PRICE_BU = 33.33
const MARKERS = [PRICE_A, PRICE_B, PRICE_BU]

const pricesOf = (unit: string) => (lines: { unit: string; unit_cost_usd: number }[]) =>
  lines.filter((l) => l.unit === unit).map((l) => l.unit_cost_usd)
const inputPrices = pricesOf('input')
const outputPrices = pricesOf('output')
const OUTPUT_A = 55.55

const REGION_E = '9a1e0000-0000-4000-8000-000000112304'
const OU_E_FULL = '9a1e0000-0000-4000-8000-000000112316'
const OU_E_PART = '9a1e0000-0000-4000-8000-000000112317'
const CARD_E1 = '9a1e0000-0000-4000-8000-000000112334'
const CARD_E2 = '9a1e0000-0000-4000-8000-000000112335'
const CARD_E_FULL = '9a1e0000-0000-4000-8000-000000112336'
const CARD_E_PART = '9a1e0000-0000-4000-8000-000000112337'
const ROLL = '2026-06-01T12:00:00Z'
const REGION_F = '9a1e0000-0000-4000-8000-000000112305'
const OU_F = '9a1e0000-0000-4000-8000-000000112318'
const IN_F = '9a1e0000-0000-4000-8000-000000112325'
const CARD_F_CLAUDE = '9a1e0000-0000-4000-8000-000000112338'
const CARD_F_CODEX = '9a1e0000-0000-4000-8000-000000112339'
const CARD_E_CODEX = '9a1e0000-0000-4000-8000-000000112340'

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES
      ('${REGION_A}', 'rl-a', 'Rate lines A'), ('${REGION_B}', 'rl-b', 'Rate lines B'), ('${REGION_C}', 'rl-c', 'Rate lines C');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU_A_ROOT}', '${REGION_A}', 'rla'::ltree, 'rla', 'A root', 'bu', FALSE),
      ('${OU_A_BU}', '${REGION_A}', 'rla.bu'::ltree, 'rla-bu', 'A Business Unit', 'bu', TRUE),
      ('${OU_A_TEAM}', '${REGION_A}', 'rla.bu.team'::ltree, 'rla-team', 'A team', 'team', FALSE),
      ('${OU_B}', '${REGION_B}', 'rlb'::ltree, 'rlb', 'B unit', 'bu', TRUE),
      ('${OU_C}', '${REGION_C}', 'rlc'::ltree, 'rlc', 'C unit', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${IN_BU}', 'oid-rl-bu', 'bu@rl.test', '${REGION_A}', '${OU_A_TEAM}'),
      ('${IN_A}', 'oid-rl-a', 'a@rl.test', '${REGION_A}', '${OU_A_ROOT}'),
      ('${IN_B}', 'oid-rl-b', 'b@rl.test', '${REGION_B}', '${OU_B}'),
      ('${IN_C}', 'oid-rl-c', 'c@rl.test', '${REGION_C}', '${OU_C}');
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
      ('${CARD_A}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_A}', NULL),
      ('${CARD_B}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_B}', NULL),
      ('${CARD_BU}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_A}', '${OU_A_BU}');
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
      ('${CARD_A}', 'input', 1000000, ${PRICE_A}, NULL, 'region A'),
      ('${CARD_A}', 'output', 1000000, ${OUTPUT_A}, NULL, 'region A'),
      ('${CARD_B}', 'input', 1000000, ${PRICE_B}, NULL, 'region B'),
      ('${CARD_BU}', 'input', 1000000, ${PRICE_BU}, NULL, 'Business Unit');
    INSERT INTO region (id, code, display_name) VALUES ('${REGION_E}', 'rl-e', 'Rate lines E');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU_E_FULL}', '${REGION_E}', 'rlef'::ltree, 'rle-full', 'E full card', 'bu', TRUE),
      ('${OU_E_PART}', '${REGION_E}', 'rlep'::ltree, 'rle-part', 'E input-only card', 'bu', TRUE);
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
      ('${CARD_E1}', 'anthropic:claude-code', '[2026-01-01, ${ROLL})'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_E}', NULL),
      ('${CARD_E2}', 'anthropic:claude-code', '[${ROLL}, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 2, '${REGION_E}', NULL),
      ('${CARD_E_FULL}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_E}', '${OU_E_FULL}'),
      ('${CARD_E_PART}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_E}', '${OU_E_PART}');
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
      ('${CARD_E1}', 'input', 1000000, 1, NULL, 'region E v1'),
      ('${CARD_E1}', 'output', 1000000, 2, NULL, 'region E v1'),
      ('${CARD_E2}', 'input', 1000000, 3, NULL, 'region E v2'),
      ('${CARD_E2}', 'output', 1000000, 4, NULL, 'region E v2'),
      ('${CARD_E_FULL}', 'input', 1000000, 7, NULL, 'E full'),
      ('${CARD_E_FULL}', 'output', 1000000, 8, NULL, 'E full'),
      ('${CARD_E_PART}', 'input', 1000000, 9, NULL, 'E input only');
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
      ('${CARD_E_CODEX}', 'openai:codex', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_E}', NULL);
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
      ('${CARD_E_CODEX}', 'input', 1000000, 47, NULL, 'E Codex');
    INSERT INTO region (id, code, display_name) VALUES ('${REGION_F}', 'rl-f', 'Rate lines F');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${OU_F}', '${REGION_F}', 'rlf'::ltree, 'rlf', 'F unit', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${IN_F}', 'oid-rl-f', 'f@rl.test', '${REGION_F}', '${OU_F}');
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
      ('${CARD_F_CLAUDE}', 'anthropic:claude-code', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_F}', NULL),
      ('${CARD_F_CODEX}', 'openai:codex', '[2026-01-01, 2099-01-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, '${REGION_F}', NULL);
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
      ('${CARD_F_CLAUDE}', 'input', 1000000, 41, NULL, 'F Claude'),
      ('${CARD_F_CODEX}', 'input', 1000000, 43, NULL, 'F Codex');
  `)
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('savings estimates read the cards that price the usage, never another region or unit', () => {
  it("a person in a Business Unit with its own card gets its prices, and the region's only where it has none", async () => {
    const lines = await fetchRateLines(t.db, { teammateId: IN_BU })
    expect(inputPrices(lines)).toEqual([PRICE_BU])
    expect(outputPrices(lines)).toEqual([OUTPUT_A])
    expect(lines.some((l) => l.unit_cost_usd === PRICE_A || l.unit_cost_usd === PRICE_B)).toBe(false)
  })

  it("a person whose unit has no Business Unit card gets their region's card, not another region's", async () => {
    const lines = await fetchRateLines(t.db, { teammateId: IN_A })
    expect(inputPrices(lines)).toEqual([PRICE_A])
    expect(outputPrices(lines)).toEqual([OUTPUT_A])
    expect(lines.some((l) => l.unit_cost_usd === PRICE_B || l.unit_cost_usd === PRICE_BU)).toBe(false)
    expect(inputPrices(await fetchRateLines(t.db, { teammateId: IN_B }))).toEqual([PRICE_B])
  })

  it("a person in a region with no card gets the organisation's card alone", async () => {
    const lines = await fetchRateLines(t.db, { teammateId: IN_C })
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => MARKERS.includes(l.unit_cost_usd))).toBe(false)
  })

  it("a Business Unit's forecast uses its own card, and a unit without one its region's", async () => {
    expect(inputPrices(await fetchRateLines(t.db, { costOwningUnitId: OU_A_BU }))).toEqual([PRICE_BU])
    expect(inputPrices(await fetchRateLines(t.db, { costOwningUnitId: OU_B }))).toEqual([PRICE_B])
  })
})

describe('every line says which card it came from', () => {
  it("a Codex card's model-less line comes back marked as the Codex card's, and the Claude card's as Claude's", async () => {
    const lines = (await fetchRateLines(t.db, { teammateId: IN_F })).filter(
      (l) => l.unit === 'input',
    )
    expect(
      lines
        .filter((l) => l.unit_cost_usd === 43 || l.unit_cost_usd === 41)
        .map((l) => [l.scope, l.model, l.unit_cost_usd])
        .sort(),
    ).toEqual([
      ['anthropic:claude-code', null, 41],
      ['openai:codex', null, 43],
    ])
    expect(lines.every((l) => typeof l.scope === 'string' && l.scope.length > 0)).toBe(true)
  })

  it("lines for a session come from the Claude card only, never a Codex card in the same region", async () => {
    const lines = await fetchRateLinesDuring(t.db, '2026-06-01T13:00:00Z', '2026-06-01T14:00:00Z', REGION_E, OU_E_PART)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => l.unit_cost_usd === 47)).toBe(false)
    expect(lines.every((l) => l.scope === 'anthropic:claude-code')).toBe(true)
  })
})

describe('a session keeps its prices when no line that priced it changed', () => {
  const during = (orgUnitId: string, from: string, to: string) => fetchRateLinesDuring(t.db, from, to, REGION_E, orgUnitId)

  it('a region card rolling over under a Business Unit card that sets every line leaves the session its lines', async () => {
    const lines = await during(OU_E_FULL, '2026-06-01T11:00:00Z', '2026-06-01T13:00:00Z')
    expect(inputPrices(lines)).toEqual([7])
    expect(outputPrices(lines)).toEqual([8])
  })

  it('a region card rolling over that priced one of the lines leaves the session without lines', async () => {
    expect(await during(OU_E_PART, '2026-06-01T11:00:00Z', '2026-06-01T13:00:00Z')).toEqual([])
  })

  it('a session inside one version gets that version where the Business Unit card sets nothing', async () => {
    const lines = await during(OU_E_PART, '2026-06-01T13:00:00Z', '2026-06-01T14:00:00Z')
    expect(inputPrices(lines)).toEqual([9])
    expect(outputPrices(lines)).toEqual([4])
  })
})
