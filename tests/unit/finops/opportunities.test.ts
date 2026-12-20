import { describe, it, expect, vi } from 'vitest'

import {
  foldedGroups,
  kpisOf,
  mainLever,
  modelRoutingBasis,
  percentile,
  personRowsForList,
  practiceLeverRows,
  unitRows,
  type PersonLeverRow,
} from '../../../server/finops/opportunities'
import { focusCsv, FOCUS_COLUMNS } from '../../../server/finops/focus-csv'
import {
  anomalyTone,
  cacheHitTone,
  FOLDED_UNITS_NAME,
  modelFitTone,
  rangeFromHigh,
} from '../../../shared/finops/levers'
import type { LicenceLeverRow, PersonFinding } from '../../../shared/finops/opportunities'
import { licenceStatus } from '../../../app/utils/finops-format'
import { personLevers } from '../../../server/finops/person-levers'
import { personFindings } from '../../../server/finops/snapshot'
import {
  detectFindings,
  THRESHOLDS,
  type CatalogEntry,
  type InsightCell,
  type RateLineLite,
} from '../../../server/usage/insights'
import { canViewFinops } from '../../../shared/auth/roles'
import { canAssignRole, canModifyHolderOf } from '../../../server/auth/admin-guards'

vi.mock('../../../server/db/preview-features', () => ({ isPreviewOn: vi.fn() }))

const row = (
  id: string,
  unit: string | null,
  combined: number,
  over: Partial<PersonLeverRow> = {},
): PersonLeverRow => ({
  teammate_id: id,
  name: `Person ${id}`,
  unit_id: unit,
  unit_name: unit ? `Unit ${unit}` : null,
  spend_usd: '100',
  r1_high_usd: String(combined),
  r2_high_usd: '0',
  r3_high_usd: '0',
  r4_high_usd: '0',
  r5_high_usd: '0',
  r9_high_usd: '0',
  combined_high_usd: String(combined),
  practice_levers: [],
  prompt_tokens: '1000',
  cache_read_tokens: '600',
  classified_usd: '100',
  frontier_usd: '90',
  active_days: 10,
  day_spends_usd: ['10'],
  anomaly_usd: '0',
  trial_started: false,
  frontier_findings: [],
  ...over,
})

const r1Finding = (pricedUsd: number, unpricedUsd: number, noLineModels: string[] = [], noWorkhorseModels: string[] = []): PersonFinding => ({
  id: 'frontier-overreliance',
  headline: 'frontier',
  levers: ['R1'],
  range: null,
  pricing: { pricedUsd, unpricedUsd, noLineModels, noWorkhorseModels },
})

describe('KPI tones', () => {
  it('follows the agreed thresholds', () => {
    expect([cacheHitTone(0.5), cacheHitTone(0.3), cacheHitTone(0.2)]).toEqual([
      'green',
      'amber',
      'red',
    ])
    expect([modelFitTone(0.5), modelFitTone(0.6), modelFitTone(0.81)]).toEqual([
      'green',
      'amber',
      'red',
    ])
    expect([anomalyTone(0.019), anomalyTone(0.05), anomalyTone(0.071)]).toEqual([
      'green',
      'amber',
      'red',
    ])
  })

  it('makes ranges whose low end is half the high end', () => {
    expect(rangeFromHigh(200)).toEqual({ low: 100, high: 200 })
  })
})

describe('kpisOf', () => {
  it('pools every person before dividing', () => {
    const k = kpisOf([
      row('a', 'u', 1),
      row('b', 'u', 1, {
        prompt_tokens: '3000',
        cache_read_tokens: '0',
        anomaly_usd: '10',
        day_spends_usd: ['30', '20'],
      }),
    ])
    expect(k.cacheHitRate.value).toBeCloseTo(600 / 4000)
    expect(k.cacheHitRate.tone).toBe('red')
    expect(k.modelFit.value).toBeCloseTo(0.9)
    expect(k.anomalyShare.value).toBeCloseTo(0.05)
    expect(k.costPerDevDay.mean).toBeCloseTo(10)
    expect(k.costPerDevDay.p50).toBe(20)
    expect(k.costPerDevDay.p90).toBe(30)
  })

  it('shows no figure rather than zero when there is no data', () => {
    const k = kpisOf([])
    expect(k.cacheHitRate).toEqual({ value: null, tone: null })
    expect(k.costPerDevDay).toEqual({ mean: null, p50: null, p90: null })
  })
})

describe('percentile', () => {
  it('takes the nearest rank', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9)
    expect(percentile([], 0.5)).toBeNull()
  })
})

describe('unitRows', () => {
  const people = [
    ...['a', 'b', 'c', 'd', 'e'].map((id) => row(id, 'big', 10)),
    row('f', 'small', 7),
    row('g', null, 3),
  ]
  const licence = [
    {
      lever: 'github-copilot-seats' as const,
      unitId: 'small',
      unitName: 'Unit small',
      idle: 1,
      high: 19,
    },
  ]
  const total = (rows: ReturnType<typeof unitRows>) => rows.reduce((a, u) => a + u.range.high, 0)

  it('adds up to the headline with names off, folding until no row has under five people', () => {
    const rows = unitRows(people, licence, false)
    expect(total(rows)).toBe(50 + 7 + 3 + 19)
    expect(rows.map((r) => r.kind)).toEqual(['other-small'])
    expect(rows[0]!.people).toBe(7)
    expect(rows[0]!.name).toBe(FOLDED_UNITS_NAME)
  })

  it('keeps a large unit apart when the small ones already make five', () => {
    const more = [...people, ...['h', 'i', 'j'].map((id) => row(id, 'tiny', 1))]
    const rows = unitRows(more, licence, false)
    expect(rows.map((r) => [r.kind, r.people])).toEqual([
      ['unit', 5],
      ['other-small', 5],
    ])
  })

  it('keeps every unit apart with names on, still adding up', () => {
    const rows = unitRows(people, licence, true)
    expect(total(rows)).toBe(79)
    expect(rows.map((r) => r.kind).sort()).toEqual(['unit', 'unit', 'unplaced'])
  })

  it('names the top lever, licence levers included', () => {
    const rows = unitRows(people, licence, true)
    expect(rows.find((r) => r.unitId === 'small')!.topLever).toBe(
      'Licence: idle GitHub Copilot seats',
    )
    expect(rows.find((r) => r.unitId === 'big')!.topLever).toBe('R1 Model routing')
  })
})

describe('foldedGroups', () => {
  const g = (key: string, people: number) => ({ key, people })
  it('folds nothing with names on', () => {
    expect(foldedGroups([g('a', 1), g('b', 2)], true).size).toBe(0)
  })
  it('folds small groups, then the smallest shown group while the fold is under five', () => {
    expect([...foldedGroups([g('a', 10), g('b', 6), g('c', 2), g('d', 1)], false)].sort()).toEqual(['b', 'c', 'd'])
    expect([...foldedGroups([g('a', 10), g('c', 3), g('d', 2)], false)].sort()).toEqual(['c', 'd'])
    expect(foldedGroups([g('a', 10), g('b', 5)], false).size).toBe(0)
  })
  it('folds a group with no people (licence only) without topping up', () => {
    expect([...foldedGroups([g('a', 10), g('l', 0)], false)]).toEqual(['l'])
  })
})

describe('R1 basis', () => {
  it('says the high end is a ceiling and quotes the frontier spend a month and the gap of the people it prices', () => {
    const rows = practiceLeverRows([
      row('a', 'u', 30, { frontier_usd: '90', frontier_findings: [r1Finding(90, 0)] }),
      row('b', 'u', 0, { frontier_usd: '500' }),
    ])
    expect(rows.find((r) => r.lever === 'R1')!.basis).toBe(
      'High end assumes all frontier work moves to a cheaper model; low end assumes half. ($96 a month of frontier work, 31% cheaper on the rate card)',
    )
    expect(rows.filter((r) => r.lever !== 'R1').every((r) => r.basis === null)).toBe(true)
  })

  it('has no basis when nobody has an R1 saving', () => {
    expect(modelRoutingBasis([row('a', 'u', 0)])).toBeNull()
  })

  it('quotes the gap on priced frontier spend only, and names the unpriced spend apart', () => {
    const rows = [row('a', 'u', 30, { frontier_findings: [r1Finding(90, 56, ['claude-opus-5-5'])] })]
    expect(modelRoutingBasis(rows)).toBe(
      'High end assumes all frontier work moves to a cheaper model; low end assumes half. ($96 a month of frontier work, 31% cheaper on the rate card, plus $60 a month on models with no rate line, not counted)',
    )
  })

  it('says R1 is not priced, and why, when the finding fires but no model has a rate line', () => {
    const rows = practiceLeverRows([
      row('a', 'u', 0, { practice_levers: ['R1'], frontier_findings: [r1Finding(0, 81, ['claude-opus-5-5'])] }),
      row('b', 'u', 0, { practice_levers: ['R1'], frontier_findings: [r1Finding(0, 20, ['claude-fable-5'], ['claude-opus-4-8'])] }),
    ])
    const r1 = rows.find((r) => r.lever === 'R1')!
    expect(r1.range).toBeNull()
    expect(r1.basis).toBeNull()
    expect(r1.notPriced).toBe('Not priced: no rate line for claude-opus-5-5, claude-fable-5; no cheaper model on the rate card for claude-opus-4-8')
    expect(r1.people).toBe(2)
  })

  it('shows a range, not "not priced", once any person has priced frontier spend', () => {
    const rows = practiceLeverRows([
      row('a', 'u', 0, { frontier_findings: [r1Finding(0, 81, ['claude-opus-5-5'])] }),
      row('b', 'u', 12, { frontier_findings: [r1Finding(40, 0)] }),
    ])
    expect(rows.find((r) => r.lever === 'R1')).toMatchObject({ range: { low: 6, high: 12 }, notPriced: null })
  })

  it('carries mixed pricing from the detector through the stored findings to the basis line', () => {
    const catalog: CatalogEntry[] = [
      { model_pattern: 'opus', tier: 'frontier', sort_order: 20 },
      { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 30 },
    ]
    const own = (model: string, input: number, output: number, cacheRead: number): RateLineLite[] => [
      { unit: 'input', model, unit_qty: 1_000_000, unit_cost_usd: input },
      { unit: 'output', model, unit_qty: 1_000_000, unit_cost_usd: output },
      { unit: 'cache-read', model, unit_qty: 1_000_000, unit_cost_usd: cacheRead },
    ]
    const lines = [...own('claude-opus-4-8', 5, 25, 0.5), ...own('claude-sonnet-4-6', 3, 15, 0.3)]
    const cell = (model: string, usd: number): InsightCell => ({
      day: '2026-12-01', tool: 'claude-code', model, token_type: 'input', query_source: 'main', tokens: 1, cost_usd: usd,
    })
    const cells = [cell('claude-opus-4-8', 90), cell('claude-opus-5-5', 30), cell('claude-sonnet-4-6', 10)]
    const findings = detectFindings(cells, catalog, lines)
    const r1 = personLevers(cells, catalog, findings, THRESHOLDS.MONTHLY_SCALE).levers.R1
    const stored = personFindings(findings).filter((f) => f.id === 'frontier-overreliance')
    expect(stored[0]!.pricing).toEqual({ pricedUsd: 90, unpricedUsd: 30, noLineModels: ['claude-opus-5-5'], noWorkhorseModels: [] })
    expect(modelRoutingBasis([row('a', 'u', r1, { frontier_findings: stored })])).toBe(
      'High end assumes all frontier work moves to a cheaper model; low end assumes half. ($96 a month of frontier work, 40% cheaper on the rate card, plus $32 a month on models with no rate line, not counted)',
    )
  })

  it('keeps R1 high at or under the frontier spend a month times the gap, pricing only models with their own line', () => {
    const catalog: CatalogEntry[] = [
      { model_pattern: 'opus', tier: 'frontier', sort_order: 20 },
      { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 30 },
    ]
    const own = (model: string, input: number, output: number, cacheRead: number): RateLineLite[] => [
      { unit: 'input', model, unit_qty: 1_000_000, unit_cost_usd: input },
      { unit: 'output', model, unit_qty: 1_000_000, unit_cost_usd: output },
      { unit: 'cache-read', model, unit_qty: 1_000_000, unit_cost_usd: cacheRead },
    ]
    const lines: RateLineLite[] = [
      { unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 3 },
      { unit: 'output', model: null, unit_qty: 1_000_000, unit_cost_usd: 15 },
      ...own('claude-opus-4-8', 5, 25, 0.5),
      ...own('claude-sonnet-4-6', 3, 15, 0.3),
    ]
    const cell = (model: string, usd: number): InsightCell => ({
      day: '2026-12-01', tool: 'claude-code', model, token_type: 'output', query_source: 'main', tokens: 1, cost_usd: usd,
    })
    const cells = [cell('claude-opus-4-8', 90), cell('claude-opus-5-5', 30), cell('claude-sonnet-4-6', 10)]
    const findings = detectFindings(cells, catalog, lines)
    const r1 = personLevers(cells, catalog, findings, THRESHOLDS.MONTHLY_SCALE).levers.R1
    const ratio = 0.0246 / 0.041
    expect(r1).toBeCloseTo(90 * (30 / 28) * (1 - ratio), 1)
    expect(r1).toBeLessThanOrEqual(120 * (30 / 28) * (1 - ratio))
  })
})

describe('licence lever labels', () => {
  const lic = (over: Partial<LicenceLeverRow>): LicenceLeverRow => ({
    lever: 'github-copilot-seats',
    name: 'Licence: idle GitHub Copilot seats',
    range: null,
    idleSeats: 35,
    unavailable: null,
    ...over,
  })

  it('shows the range when the seats are priced', () => {
    expect(licenceStatus(lic({ range: { low: 10, high: 20 } }))).toBeNull()
  })

  it('says where an Admin sets a missing seat price, per provider', () => {
    expect(licenceStatus(lic({}))).toEqual({
      text: 'No seat price.',
      place: { label: 'Admin, Provider governance, Copilot rate plans', to: '/admin/policies/provider-governance' },
    })
    expect(licenceStatus(lic({ lever: 'm365-copilot-seats', idleSeats: 4 }))).toEqual({
      text: 'No seat price.',
      place: { label: 'Admin, Rate cards', to: '/admin/rate-cards' },
    })
  })

  it('names why a seat list cannot be used', () => {
    const m365 = (unavailable: LicenceLeverRow['unavailable']) =>
      licenceStatus(lic({ lever: 'm365-copilot-seats', idleSeats: null, unavailable }))?.text
    expect(m365('off')).toBe('Microsoft 365 is not turned on')
    expect(m365('not-connected')).toBe('Microsoft 365 is not connected')
    expect(m365('not-read')).toBe('Seat list not read yet')
    expect(licenceStatus(lic({ idleSeats: null, unavailable: 'not-read' }))).toEqual({ text: 'Seat list not read yet', place: null })
  })

  it('does not ask for a price when idle seats cannot be counted', () => {
    expect(licenceStatus(lic({ lever: 'm365-copilot-seats', idleSeats: null }))!.text).toBe(
      'Idle seats not counted: the tenant hides names in its usage reports',
    )
  })
})

describe('practiceLeverRows', () => {
  it('prices dollar levers and counts people on people-only levers', () => {
    const rows = practiceLeverRows([
      row('a', 'u', 10, { practice_levers: ['R1', 'R7'] }),
      row('b', 'u', 0),
    ])
    expect(rows.find((r) => r.lever === 'R1')).toMatchObject({
      range: { low: 5, high: 10 },
      people: 1,
    })
    expect(rows.find((r) => r.lever === 'R7')).toMatchObject({ range: null, people: 1 })
  })
})

describe('person list', () => {
  it('sorts by dollars, drops people with nothing to save and names the main lever', () => {
    const list = personRowsForList([
      row('a', 'u', 5),
      row('b', 'u', 0),
      row('c', 'u', 9, { r9_high_usd: '12' }),
    ])
    expect(list.map((p) => p.teammateId)).toEqual(['c', 'a'])
    expect(list[0]!.mainLever).toBe('R9')
    expect(list[0]!.trialStarted).toBe(false)
    expect(mainLever(row('z', 'u', 0))).toBeNull()
  })
})

describe('FOCUS export', () => {
  const people = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) =>
    row(id, id === 'f' ? 'small' : 'big', 10),
  )
  const licence = [
    {
      lever: 'm365-copilot-seats' as const,
      name: 'Licence: idle Microsoft 365 Copilot seats',
      range: { low: 15, high: 30 },
      idleSeats: 1,
      unavailable: null,
    },
  ]

  it('uses the FOCUS column names', () => {
    const csv = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: false })
    expect(csv.split('\n')[0]).toBe(FOCUS_COLUMNS.join(','))
    expect(csv).toContain('2026-11-20T00:00:00Z,2026-12-18T00:00:00Z,USD')
  })

  it('names nobody with names off, and folds small units', () => {
    const csv = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: false })
    expect(csv).not.toContain('Person a')
    expect(csv).toContain(FOLDED_UNITS_NAME)
  })

  it('folds people with no Business Unit too when names are off', () => {
    const withUnplaced = [...people, row('g', null, 4)]
    const csv = focusCsv({ leverDay: '2026-12-17', rows: withUnplaced, licence, namedPeople: false })
    expect(csv).not.toContain('Not placed in a Business Unit')
  })

  it('carries each dollar of spend once in EffectiveCost', () => {
    const csv = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: true })
    const cost = FOCUS_COLUMNS.indexOf('EffectiveCost')
    const sum = csv
      .trim()
      .split('\n')
      .slice(1)
      .reduce((a, l) => a + Number(l.split(',')[cost]), 0)
    const spend = people.reduce((a, r) => a + Number(r.spend_usd), 0)
    expect(sum).toBeCloseTo(spend + 30, 6)
  })

  it('names people with names on and marks per-lever rows as overlapping', () => {
    const csv = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: true })
    expect(csv).toContain('Person a')
    expect(csv).toContain('Levers overlap, do not add')
    expect(csv).toContain('Microsoft 365 Copilot')
  })

  it('says the figures are incomplete while people are pending, as its second line, and adds no cost', () => {
    const lever = FOCUS_COLUMNS.indexOf('x_Lever')
    const cost = FOCUS_COLUMNS.indexOf('EffectiveCost')
    const complete = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: true, peoplePending: 0 })
    expect(complete.split('\n').some((l) => l.split(',')[lever] === 'incomplete')).toBe(false)
    const short = focusCsv({ leverDay: '2026-12-17', rows: people, licence, namedPeople: true, peoplePending: 2 })
    const second = short.split('\n')[1]!.split(',')
    expect(second[lever]).toBe('incomplete')
    expect(Number(second[cost])).toBe(0)
    expect(short.split('\n')[1]).toContain('Savings for 2 people are not worked out yet')
    expect(short.split('\n').length).toBe(complete.split('\n').length + 1)
  })
})

describe('FinOps role', () => {
  it('admits finops and Admins only', () => {
    expect(canViewFinops('finops')).toBe(true)
    expect(canViewFinops('platform-admin')).toBe(true)
    expect(canViewFinops('admin')).toBe(false)
    expect(canViewFinops('manager')).toBe(false)
    expect(canViewFinops(null)).toBe(false)
  })

  it('is granted and taken away by an Admin only', () => {
    expect(canAssignRole('platform-admin', 'finops')).toBe(true)
    expect(canAssignRole('admin', 'finops')).toBe(false)
    expect(canModifyHolderOf('admin', 'finops')).toBe(false)
  })
})
