import { describe, it, expect } from 'vitest'
import {
  anomalySpend,
  personLevers,
  practiceLeversOf,
  projectLevers,
  toolModelKey,
} from '../../../server/finops/person-levers'
import {
  arithmeticSavings,
  cheaperModelReference,
  detectFindings,
  frontierGapsOf,
  THRESHOLDS,
  type CatalogEntry,
  type Finding,
  type InsightCell,
  type RateLineLite,
} from '../../../server/usage/insights'

const catalog: CatalogEntry[] = [
  { model_pattern: 'opus', tier: 'frontier', sort_order: 10 },
  { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 20 },
  { model_pattern: 'gpt-6', tier: 'frontier', sort_order: 71 },
]

const cell = (over: Partial<InsightCell>): InsightCell => ({
  day: '2026-12-01',
  tool: 'claude-code',
  model: 'claude-opus-5',
  token_type: 'output',
  query_source: 'repl_main_thread',
  tokens: 1000,
  cost_usd: 10,
  ...over,
})

const PRICED_OPUS = { priced_models: 'anthropic:claude-code/claude-opus-5', priced_model_gaps: 'anthropic:claude-code/claude-opus-5=0.8000' }
const FRONTIER_FINDINGS = ['frontier-overreliance', 'subagents-on-frontier']

const finding = (id: string, estimate: number | null, related: string[] = []): Finding => ({
  id,
  severity: 'medium',
  group: 'tool-mastery',
  headline: id,
  evidence: FRONTIER_FINDINGS.includes(id) ? PRICED_OPUS : {},
  related_levers: related,
  estimated_monthly_savings_usd: estimate === null ? null : estimate.toFixed(2),
})

describe('arithmeticSavings', () => {
  it('undoes the halving for every detector but aux-overhead', () => {
    expect(arithmeticSavings(finding('frontier-overreliance', 50))).toBe(100)
    expect(arithmeticSavings(finding('aux-overhead', 50))).toBe(50)
    expect(arithmeticSavings(finding('model-concentration', null))).toBeNull()
  })
})

describe('cheaperModelReference', () => {
  it('prices an OpenAI frontier model against an OpenAI workhorse, and Claude against Sonnet', () => {
    expect(cheaperModelReference('gpt-6')).toBe('gpt-5-mini')
    expect(cheaperModelReference('o3-pro')).toBe('gpt-5-mini')
    expect(cheaperModelReference('codex-max')).toBe('gpt-5-mini')
    expect(cheaperModelReference('claude-opus-5')).toBe('claude-sonnet')
  })
})

describe('personLevers', () => {
  const scale = 30 / 28
  const cells = [
    cell({ cost_usd: 60, query_source: 'repl_main_thread' }),
    cell({ cost_usd: 40, query_source: 'agent:explore' }),
    cell({ model: 'claude-sonnet-5', cost_usd: 20 }),
  ]

  it('spreads each lever over its own rows and adds back to the full arithmetic', () => {
    const r1High = 100 * scale * 0.5
    const r9High = 40 * scale * 0.5
    const p = personLevers(
      cells,
      catalog,
      [finding('frontier-overreliance', r1High / 2), finding('subagents-on-frontier', r9High / 2)],
      scale,
    )
    expect(p.levers.R1).toBeCloseTo(r1High, 1)
    expect(p.levers.R9).toBeCloseTo(r9High, 1)
    expect(p.spendUsd).toBe(120)
  })

  it('counts a subagent row once under the larger lever, so the combined total never stacks R1 and R9', () => {
    const p = personLevers(
      cells,
      catalog,
      [
        finding('frontier-overreliance', 100 * scale * 0.25),
        finding('subagents-on-frontier', 40 * scale * 0.4),
      ],
      scale,
    )
    const r1Frac = 0.5
    const r9Frac = 0.8
    const expected = 60 * scale * r1Frac + 40 * scale * Math.max(r1Frac, r9Frac)
    expect(p.combined).toBeCloseTo(expected, 2)
    expect(p.combined).toBeLessThan(p.levers.R1 + p.levers.R9)
  })

  it('caps a lever at the spend it prices', () => {
    const p = personLevers(cells, catalog, [finding('frontier-overreliance', 10_000)], scale)
    expect(p.levers.R1).toBeCloseTo(100 * scale, 6)
  })

  it('keeps per tool and model savings that add up to the person', () => {
    const p = personLevers(cells, catalog, [finding('frontier-overreliance', 20)], scale)
    const sum = [...p.byToolModel.values()].reduce((a, t) => a + t.combined, 0)
    expect(sum).toBeCloseTo(p.combined, 6)
  })

  const own = (model: string, input: number, output: number, cacheRead: number): RateLineLite[] => [
    { unit: 'input', model, unit_qty: 1_000_000, unit_cost_usd: input },
    { unit: 'output', model, unit_qty: 1_000_000, unit_cost_usd: output },
    { unit: 'cache-read', model, unit_qty: 1_000_000, unit_cost_usd: cacheRead },
  ]

  it('gives each priced frontier model its own gap, so a project on a zero-gap model gets nothing and the projects add back to R1', () => {
    const lines = [...own('claude-opus-4-8', 5, 25, 0.5), ...own('claude-opus-4-1', 3, 15, 0.3), ...own('claude-sonnet-4-6', 3, 15, 0.3)]
    const wide = cell({ model: 'claude-opus-4-8', token_type: 'input', cost_usd: 60 })
    const level = cell({ model: 'claude-opus-4-1', token_type: 'input', cost_usd: 30 })
    const cells = [wide, level, cell({ model: 'claude-sonnet-4-6', token_type: 'input', cost_usd: 5 })]
    const findings = detectFindings(cells, catalog, lines)
    const r1Finding = findings.find((f) => f.id === 'frontier-overreliance')!
    const gaps = frontierGapsOf(r1Finding)
    expect(gaps['anthropic:claude-code/claude-opus-4-8']).toBeCloseTo(0.4, 12)
    expect(gaps['anthropic:claude-code/claude-opus-4-1']).toBe(0)
    const r1 = arithmeticSavings(r1Finding)!
    expect(r1).toBeCloseTo(60 * 0.4 * THRESHOLDS.MONTHLY_SCALE, 1)
    const p = personLevers(cells, catalog, findings, scale)
    expect(p.levers.R1).toBeCloseTo(r1, 6)
    expect(p.byToolModel.get(toolModelKey('claude-code', 'claude-opus-4-1'))!.levers.R1).toBe(0)
    const total = new Map([...p.byToolModel].map(([k, t]) => [k, t.spend]))
    const projectA = projectLevers(p, total, new Map([[toolModelKey('claude-code', 'claude-opus-4-8'), 60]]))
    const projectB = projectLevers(p, total, new Map([[toolModelKey('claude-code', 'claude-opus-4-1'), 30]]))
    expect(projectB.levers.R1).toBe(0)
    expect(projectB.combined).toBe(0)
    expect(projectA.levers.R1).toBeCloseTo(r1, 6)
    expect(projectA.levers.R1 + projectB.levers.R1).toBeCloseTo(p.levers.R1, 6)
  })

  it('gives an unpriced frontier model no share of R1, so a project worked only on it gets nothing', () => {
    const lines = [...own('claude-opus-4-8', 5, 25, 0.5), ...own('claude-sonnet-4-6', 3, 15, 0.3)]
    const priced = cell({ model: 'claude-opus-4-8', token_type: 'input', cost_usd: 60 })
    const unpriced = cell({ model: 'claude-opus-5-5', token_type: 'input', cost_usd: 30 })
    const cells = [priced, unpriced, cell({ model: 'claude-sonnet-4-6', token_type: 'input', cost_usd: 5 })]
    const findings = detectFindings(cells, catalog, lines)
    const r1 = arithmeticSavings(findings.find((f) => f.id === 'frontier-overreliance')!)!
    expect(r1).toBeGreaterThan(0)
    const p = personLevers(cells, catalog, findings, scale)
    expect(p.levers.R1).toBeCloseTo(r1, 6)
    expect(p.byToolModel.get(toolModelKey('claude-code', 'claude-opus-5-5'))!.levers.R1).toBe(0)
    const total = new Map([...p.byToolModel].map(([k, t]) => [k, t.spend]))
    const projectA = projectLevers(p, total, new Map([[toolModelKey('claude-code', 'claude-opus-4-8'), 60]]))
    const projectB = projectLevers(p, total, new Map([[toolModelKey('claude-code', 'claude-opus-5-5'), 30]]))
    expect(projectB.levers.R1).toBe(0)
    expect(projectB.combined).toBe(0)
    expect(projectA.levers.R1).toBeCloseTo(r1, 6)
  })

  it('reads the KPI inputs from the same cells', () => {
    const p = personLevers(
      [
        cell({ token_type: 'input', tokens: 300, cost_usd: 1 }),
        cell({ token_type: 'cache-read', tokens: 700, cost_usd: 1, day: '2026-12-02' }),
        cell({ model: 'unknown-model', cost_usd: 5, day: '2026-12-02' }),
      ],
      catalog,
      [],
      scale,
    )
    expect(p.kpi.promptTokens).toBe(1000)
    expect(p.kpi.cacheReadTokens).toBe(700)
    expect(p.kpi.classifiedUsd).toBe(2)
    expect(p.kpi.frontierUsd).toBe(2)
    expect(p.kpi.activeDays).toBe(2)
  })

  it('counts a day with usage as active even when it cost nothing, but not a day the disowned subtraction emptied', () => {
    const p = personLevers(
      [
        cell({ tokens: 1000, cost_usd: 10, day: '2026-12-01' }),
        cell({ model: 'free-model', tokens: 1000, cost_usd: 0, day: '2026-12-02' }),
        cell({ tokens: 0, cost_usd: 0, day: '2026-12-03' }),
      ],
      catalog,
      [],
      scale,
    )
    expect(p.kpi.activeDays).toBe(2)
    expect([...p.kpi.daySpends].sort((a, b) => a - b)).toEqual([0, 10])
  })

  it('counts cache writes as prompt tokens, so a write-heavy window shows poor reuse', () => {
    const p = personLevers(
      [
        cell({ token_type: 'input', tokens: 100_000, cost_usd: 1 }),
        cell({ token_type: 'cache-write', tokens: 800_000, cost_usd: 1 }),
        cell({ token_type: 'cache-read', tokens: 100_000, cost_usd: 1 }),
      ],
      catalog,
      [],
      scale,
    )
    expect(p.kpi.cacheReadTokens / p.kpi.promptTokens).toBeCloseTo(0.1, 6)
  })
})

describe('anomalySpend', () => {
  it('counts days over three times the median and at least $20', () => {
    expect(anomalySpend([5, 5, 5, 5, 40])).toBe(40)
    expect(anomalySpend([5, 5, 5, 5, 19])).toBe(0)
    expect(anomalySpend([30, 30, 30])).toBe(0)
  })
})

describe('practiceLeversOf', () => {
  it('lists the levers a person has, people-only ones included', () => {
    expect(
      practiceLeversOf([
        finding('cache-write-churn', 5, ['R6', 'R2']),
        finding('turn-churn', null, ['R8']),
      ]),
    ).toEqual(['R2', 'R6', 'R8'])
  })
})

describe('projectLevers', () => {
  it("shares a person's savings by the project's spend per tool and model", () => {
    const key = toolModelKey('claude-code', 'claude-opus-5')
    const person = {
      byToolModel: new Map([
        [key, { spend: 100, levers: { R1: 40, R9: 10, R2: 0, R5: 0, R4: 0, R3: 0 }, combined: 45 }],
      ]),
    }
    const p = projectLevers(person, new Map([[key, 200]]), new Map([[key, 50]]))
    expect(p.levers.R1).toBe(10)
    expect(p.combined).toBeCloseTo(11.25, 6)
    expect(p.spendUsd).toBe(50)
  })

  it('never gives a project more than the person has', () => {
    const key = toolModelKey('codex', 'gpt-6')
    const person = {
      byToolModel: new Map([
        [key, { spend: 10, levers: { R1: 4, R9: 0, R2: 0, R5: 0, R4: 0, R3: 0 }, combined: 4 }],
      ]),
    }
    expect(projectLevers(person, new Map([[key, 10]]), new Map([[key, 30]])).combined).toBe(4)
  })
})
