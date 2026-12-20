// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  blendedCostPerTurn,
  compoundSavings,
  detectFindings,
  frontierGapsOf,
  priceFrontierMove,
  resolveTier,
  THRESHOLDS,
  type CatalogEntry,
  type InsightCell,
  type RateLineLite,
  type SignalCell,
} from '../../../server/usage/insights'

const CATALOG: CatalogEntry[] = [
  { model_pattern: 'fable', tier: 'frontier', sort_order: 10 },
  { model_pattern: 'opus', tier: 'frontier', sort_order: 20 },
  { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 30 },
  { model_pattern: 'haiku', tier: 'lightweight', sort_order: 40 },
]

const WILDCARD_LINES: RateLineLite[] = [
  { unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 3 },
  { unit: 'output', model: null, unit_qty: 1_000_000, unit_cost_usd: 15 },
  { unit: 'cache-read', model: null, unit_qty: 1_000_000, unit_cost_usd: 0.3 },
  { unit: 'cache-write', model: null, unit_qty: 1_000_000, unit_cost_usd: 3.75 },
]

const cell = (over: Partial<InsightCell>): InsightCell => ({
  day: '2026-06-01',
  tool: 'claude-code',
  model: 'claude-fable-5',
  token_type: 'input',
  query_source: 'main',
  tokens: 0,
  cost_usd: 0,
  ...over,
})

const ownLines = (model: string, input: number, output: number, cacheRead: number): RateLineLite[] => [
  { unit: 'input', model, unit_qty: 1_000_000, unit_cost_usd: input },
  { unit: 'output', model, unit_qty: 1_000_000, unit_cost_usd: output },
  { unit: 'cache-read', model, unit_qty: 1_000_000, unit_cost_usd: cacheRead },
]

const MODEL_LINES: RateLineLite[] = [
  ...WILDCARD_LINES,
  ...ownLines('claude-fable-5', 15, 75, 1.5),
  ...ownLines('claude-opus-4-8', 5, 25, 0.5),
  ...ownLines('claude-sonnet-4-6', 3, 15, 0.3),
]
const FABLE_RATIO = 0.0246 / 0.123
const OPUS_RATIO = 0.0246 / 0.041

const byId = (cells: InsightCell[], lines = WILDCARD_LINES) =>
  new Map(detectFindings(cells, CATALOG, lines).map((f) => [f.id, f]))

describe('resolveTier', () => {
  it('substring-matches with sort_order tie-break; unknown → null', () => {
    expect(resolveTier('claude-fable-5', CATALOG)).toBe('frontier')
    expect(resolveTier('us.anthropic.claude-sonnet-4-6', CATALOG)).toBe('workhorse')
    expect(resolveTier('claude-3-5-haiku-20241022', CATALOG)).toBe('lightweight')
    expect(resolveTier('mystery-model-x', CATALOG)).toBeNull()
  })
})

describe('compoundSavings (AEUF port)', () => {
  it('compounds multiplicatively, not additively', () => {
    expect(compoundSavings([0.3, 0.15])).toBeCloseTo(0.405, 6)
    expect(compoundSavings([])).toBe(0)
    expect(compoundSavings([1.5])).toBe(1)
  })
})

describe('blendedCostPerTurn', () => {
  it('5k in / 1k out / 40% cached over the rate lines', () => {
    expect(blendedCostPerTurn(WILDCARD_LINES, 'any')).toBeCloseTo(0.0246, 6)
  })
  it('null when the card lacks rates', () => {
    expect(blendedCostPerTurn([], 'any')).toBeNull()
  })
})

describe('cache-hit-starvation', () => {
  const mk = (input: number, cacheRead: number) => [
    cell({ token_type: 'input', tokens: input, cost_usd: (input / 1e6) * 3 }),
    cell({ token_type: 'cache-read', tokens: cacheRead, cost_usd: (cacheRead / 1e6) * 0.3 }),
    cell({ model: 'claude-haiku-4-5', token_type: 'output', tokens: 1000, cost_usd: 30 }),
  ]

  it('fires just under the ratio threshold with enough volume', () => {
    const f = byId(mk(1_900_000, 600_000)).get('cache-hit-starvation')!
    expect(f).toBeDefined()
    expect(f.evidence.cache_hit_ratio).toBeCloseTo(0.24, 2)
    expect(f.related_levers).toEqual(['R2', 'R3'])
    const moved = (0.5 - 0.24) * 2_500_000
    const expected = ((moved * 2.7) / 1e6) * 0.5 * (30 / 28)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(expected, 1)
  })

  it('silent at/above the ratio threshold or under the volume floor', () => {
    expect(byId(mk(1_500_000, 500_000)).get('cache-hit-starvation')).toBeUndefined()
    expect(byId(mk(190_000, 60_000)).get('cache-hit-starvation')).toBeUndefined()
  })

  it('prices each model at its own rates, and leaves an OpenAI model unpriced without its own line', () => {
    const codex = (input: number, cacheRead: number) => [
      cell({ tool: 'codex', model: 'gpt-5-codex', token_type: 'input', tokens: input, cost_usd: 0 }),
      cell({ tool: 'codex', model: 'gpt-5-codex', token_type: 'cache-read', tokens: cacheRead, cost_usd: 0 }),
    ]
    const wildcardOnly = byId(codex(1_900_000, 600_000)).get('cache-hit-starvation')!
    expect(wildcardOnly.estimated_monthly_savings_usd).toBeNull()

    const openAiLines: RateLineLite[] = [
      ...WILDCARD_LINES,
      { unit: 'input', model: 'gpt-5-codex', unit_qty: 1_000_000, unit_cost_usd: 1.25, scope: 'openai:codex' },
      { unit: 'cache-read', model: 'gpt-5-codex', unit_qty: 1_000_000, unit_cost_usd: 0.125, scope: 'openai:codex' },
    ]
    const mixed = [...mk(950_000, 300_000).slice(0, 2), ...codex(950_000, 300_000)]
    const f = byId(mixed, openAiLines).get('cache-hit-starvation')!
    const gap = (1_250_000 * 2.7 + 1_250_000 * 1.125) / 1e6
    const expected = (0.5 - 0.24) * gap * 0.5 * (30 / 28)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(expected, 1)
  })

  it("prices Codex usage at the Codex card's model-less line, and never Claude usage at it", () => {
    const codexCard: RateLineLite[] = [
      { unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 2, scope: 'openai:codex' },
      { unit: 'cache-read', model: null, unit_qty: 1_000_000, unit_cost_usd: 0.2, scope: 'openai:codex' },
      { unit: 'output', model: null, unit_qty: 1_000_000, unit_cost_usd: 8, scope: 'openai:codex' },
    ]
    const codexOnly = [
      cell({ tool: 'codex', model: 'gpt-5-codex', token_type: 'input', tokens: 1_900_000, cost_usd: 0 }),
      cell({ tool: 'codex', model: 'gpt-5-codex', token_type: 'cache-read', tokens: 600_000, cost_usd: 0 }),
    ]
    const f = byId(codexOnly, codexCard).get('cache-hit-starvation')!
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(((0.65e6 * 1.8) / 1e6) * 0.5 * (30 / 28), 1)
    expect(byId(mk(1_900_000, 600_000), codexCard).get('cache-hit-starvation')!.estimated_monthly_savings_usd).toBeNull()
    expect(blendedCostPerTurn(codexCard, 'gpt-5')).not.toBeNull()
    expect(blendedCostPerTurn(codexCard, 'claude-opus-4')).toBeNull()
  })

  it('a model already at the target saves nothing, even when the blend is under it', () => {
    const atTarget = [
      cell({ model: 'claude-opus-4', token_type: 'input', tokens: 500_000, cost_usd: 1.5 }),
      cell({ model: 'claude-opus-4', token_type: 'cache-read', tokens: 500_000, cost_usd: 0.15 }),
      cell({ tool: 'codex', model: 'gpt-5-codex', token_type: 'input', tokens: 2_000_000, cost_usd: 0 }),
    ]
    const f = byId(atTarget).get('cache-hit-starvation')!
    expect(f).toBeDefined()
    expect(Number(f.estimated_monthly_savings_usd)).toBe(0)
  })
})

describe('cache-write-churn', () => {
  const mk = (write: number, read: number) => [
    cell({ token_type: 'cache-write', tokens: write, cost_usd: (write / 1e6) * 3.75 }),
    cell({ token_type: 'cache-read', tokens: read, cost_usd: (read / 1e6) * 0.3 }),
  ]

  it('fires when writes exceed 1.5× reads on ≥2M cache tokens', () => {
    const f = byId(mk(2_000_000, 500_000)).get('cache-write-churn')!
    expect(f).toBeDefined()
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(7.5 * 0.75 * 0.5 * (30 / 28), 2)
    expect(f.related_levers).toContain('R6')
  })

  it('silent at the boundary (write == 1.5×read) and under volume', () => {
    expect(byId(mk(1_500_000, 1_000_000)).get('cache-write-churn')).toBeUndefined()
    expect(byId(mk(1_500_000, 100_000)).get('cache-write-churn')).toBeUndefined()
  })
})

describe('frontier-overreliance', () => {
  const mk = (frontierUsd: number, workhorseUsd: number, unknownUsd = 0) => [
    cell({ model: 'claude-fable-5', cost_usd: frontierUsd, tokens: 1 }),
    cell({ model: 'claude-sonnet-4-6', cost_usd: workhorseUsd, tokens: 1 }),
    ...(unknownUsd > 0 ? [cell({ model: 'mystery-x', cost_usd: unknownUsd, tokens: 1 })] : []),
  ]

  it('fires above 80% frontier share at ≥$50, unpriced when the frontier model has no rate line of its own', () => {
    const f = byId(mk(81, 19)).get('frontier-overreliance')!
    expect(f).toBeDefined()
    expect(f.evidence.frontier_share).toBeCloseTo(0.81, 4)
    expect(f.estimated_monthly_savings_usd).toBeNull()
    expect(f.severity).toBe('low')
    expect(f.evidence.rate_ratio).toBeNull()
    expect(f.evidence.unpriced_frontier_spend_usd).toBe('81.00')
    expect(f.evidence.unpriced_models).toBe('claude-fable-5')
    expect(f.evidence.estimate_method).toContain('no frontier model has a rate line of its own')
  })

  it("prices the frontier model's own line against the card's real Sonnet line", () => {
    const f = byId(mk(81, 19), MODEL_LINES).get('frontier-overreliance')!
    expect(f.evidence.rate_ratio).toBeCloseTo(FABLE_RATIO, 4)
    expect(f.evidence.workhorse_reference).toBe('claude-sonnet-4-6')
    expect(f.evidence.unpriced_models).toBeNull()
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(81 * (1 - FABLE_RATIO) * 0.5 * (30 / 28), 2)
  })

  it('leaves a frontier model unpriced when the card has no workhorse line, never using the model-less line', () => {
    const noSonnet = [...WILDCARD_LINES, ...ownLines('claude-fable-5', 15, 75, 1.5)]
    const f = byId(mk(81, 19), noSonnet).get('frontier-overreliance')!
    expect(f.estimated_monthly_savings_usd).toBeNull()
    expect(f.evidence.workhorse_reference).toBeNull()
  })

  it('moves to the newest workhorse line when the card has several (Sonnet 4.6 over 4.5)', () => {
    const lines = [...MODEL_LINES, ...ownLines('claude-sonnet-4-5', 1, 5, 0.1)]
    const f = byId(mk(81, 19), lines).get('frontier-overreliance')!
    expect(f.evidence.workhorse_reference).toBe('claude-sonnet-4-6')
    expect(f.evidence.rate_ratio).toBeCloseTo(FABLE_RATIO, 4)
  })

  it('leaves a frontier model unpriced when its card prices the workhorse turn at zero or less, never a 100% saving', () => {
    const fable = [...WILDCARD_LINES, ...ownLines('claude-fable-5', 15, 75, 1.5)]
    for (const rate of [0, -1]) {
      const f = byId(mk(81, 19), [...fable, ...ownLines('claude-sonnet-4-6', rate, rate, rate)]).get('frontier-overreliance')!
      expect(f.estimated_monthly_savings_usd).toBeNull()
      expect(f.evidence.unpriced_models).toBe('claude-fable-5')
      expect(f.evidence.no_workhorse_models).toBe('claude-fable-5')
      expect(f.evidence.priced_models).toBeNull()
    }
  })

  it('leaves a model unpriced when any one rate its turn reads is zero, missing or negative, frontier or workhorse, even if the blended turn is positive', () => {
    const sonnet = ownLines('claude-sonnet-4-6', 3, 15, 0.3)
    const zeroOutput = byId(mk(81, 19), [...ownLines('claude-fable-5', 15, 0, 1.5), ...sonnet]).get('frontier-overreliance')!
    expect(zeroOutput.estimated_monthly_savings_usd).toBeNull()
    expect(zeroOutput.evidence.unpriced_models).toBe('claude-fable-5')
    expect(zeroOutput.evidence.no_workhorse_models).toBeNull()
    expect(zeroOutput.evidence.priced_models).toBeNull()
    const fable = ownLines('claude-fable-5', 15, 75, 1.5)
    for (const [input, output, cacheRead] of [[3, 0, 0.3], [0, 15, 0.3], [3, 15, -0.3]] as const) {
      const f = byId(mk(81, 19), [...fable, ...ownLines('claude-sonnet-4-6', input, output, cacheRead)]).get('frontier-overreliance')!
      expect(f.estimated_monthly_savings_usd, `${input}/${output}/${cacheRead}`).toBeNull()
      expect(f.evidence.no_workhorse_models).toBe('claude-fable-5')
    }
    expect(blendedCostPerTurn(ownLines('claude-fable-5', 15, 0, 1.5), 'claude-fable-5')).toBeNull()
  })

  it('saves nothing, and claims no negative saving, when the workhorse line is dearer than the frontier line', () => {
    const lines = [...WILDCARD_LINES, ...ownLines('claude-fable-5', 1, 5, 0.1), ...ownLines('claude-sonnet-4-6', 3, 15, 0.3)]
    const f = byId(mk(81, 19), lines).get('frontier-overreliance')!
    expect(f.estimated_monthly_savings_usd).toBe('0.00')
    expect(f.evidence.rate_ratio).toBe(1)
    expect(f.evidence.priced_models).toBe('anthropic:claude-code/claude-fable-5')
  })

  it('prices only the frontier models with a line of their own, and records the rest', () => {
    const cells = [
      cell({ model: 'claude-opus-4-8', cost_usd: 60, tokens: 1 }),
      cell({ model: 'claude-opus-5-5', cost_usd: 30, tokens: 1 }),
      cell({ tool: 'github-copilot', model: 'claude-opus-4-8', cost_usd: 20, tokens: 1 }),
      cell({ model: 'claude-sonnet-4-6', cost_usd: 10, tokens: 1 }),
    ]
    const f = byId(cells, MODEL_LINES).get('frontier-overreliance')!
    expect(f.evidence.frontier_spend_usd).toBe('110.00')
    expect(f.evidence.priced_frontier_spend_usd).toBe('60.00')
    expect(f.evidence.unpriced_frontier_spend_usd).toBe('50.00')
    expect(f.evidence.unpriced_models).toBe('claude-opus-5-5, claude-opus-4-8')
    expect(f.evidence.priced_models).toBe('anthropic:claude-code/claude-opus-4-8')
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(60 * (1 - OPUS_RATIO) * 0.5 * (30 / 28), 2)
  })

  it('sums each priced frontier model at its own gap', () => {
    const cells = [
      cell({ model: 'claude-fable-5', cost_usd: 50, tokens: 1 }),
      cell({ model: 'claude-opus-4-8', cost_usd: 40, tokens: 1 }),
      cell({ model: 'claude-sonnet-4-6', cost_usd: 10, tokens: 1 }),
    ]
    const f = byId(cells, MODEL_LINES).get('frontier-overreliance')!
    const saving = 50 * (1 - FABLE_RATIO) + 40 * (1 - OPUS_RATIO)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(saving * 0.5 * (30 / 28), 2)
    expect(f.evidence.rate_ratio).toBeCloseTo(1 - saving / 90, 4)
    const gaps = frontierGapsOf(f)
    expect(gaps['anthropic:claude-code/claude-fable-5']).toBeCloseTo(1 - FABLE_RATIO, 12)
    expect(gaps['anthropic:claude-code/claude-opus-4-8']).toBeCloseTo(1 - OPUS_RATIO, 12)
    expect(Number(f.estimated_monthly_savings_usd)).toBeLessThanOrEqual(90 * 0.5 * (30 / 28))
  })

  it('stores each gap at full precision, so a tiny real gap is never rounded to nothing', () => {
    const lines = [...ownLines('claude-fable-5', 1, 1, 1), ...ownLines('claude-sonnet-4-6', 0.99996, 0.99996, 0.99996)]
    const f = byId(mk(81, 19), lines).get('frontier-overreliance')!
    const gap = frontierGapsOf(f)['anthropic:claude-code/claude-fable-5']!
    expect(gap).toBeGreaterThan(0)
    expect(gap).toBeCloseTo(0.00004, 10)
  })

  it('guards: silent at the share boundary, under the spend floor, and under 50% classified', () => {
    expect(byId(mk(80, 20)).get('frontier-overreliance')).toBeUndefined()
    expect(byId(mk(40, 9)).get('frontier-overreliance')).toBeUndefined()
    expect(byId(mk(45, 4, 51)).get('frontier-overreliance')).toBeUndefined()
  })

  it('publishes NOTHING when the catalog classifies no model', () => {
    expect(
      new Map(
        detectFindings(mk(81, 19), [], WILDCARD_LINES).map((f) => [f.id, f]),
      ).get('frontier-overreliance'),
    ).toBeUndefined()
  })
})

describe('model-concentration', () => {
  it('fires on >90% single-model share with ≤2 distinct models and ≥$50', () => {
    const f = byId([
      cell({ model: 'claude-fable-5', cost_usd: 95, tokens: 1 }),
      cell({ model: 'claude-haiku-4-5', cost_usd: 4, tokens: 1 }),
    ]).get('model-concentration')!
    expect(f).toBeDefined()
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })

  it('silent with 3 distinct models or at the share boundary', () => {
    expect(
      byId([
        cell({ model: 'claude-fable-5', cost_usd: 95, tokens: 1 }),
        cell({ model: 'claude-haiku-4-5', cost_usd: 3, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 2, tokens: 1 }),
      ]).get('model-concentration'),
    ).toBeUndefined()
    expect(
      byId([
        cell({ model: 'claude-fable-5', cost_usd: 90, tokens: 1 }),
        cell({ model: 'claude-haiku-4-5', cost_usd: 10, tokens: 1 }),
      ]).get('model-concentration'),
    ).toBeUndefined()
  })
})

describe('aux-overhead', () => {
  const mk = (main: number, aux: number, unknown = 0) => [
    cell({ query_source: 'main', tokens: main, cost_usd: 1 }),
    cell({ query_source: 'compact', tokens: aux, cost_usd: 2 }),
    ...(unknown > 0 ? [cell({ query_source: null, tokens: unknown, cost_usd: 5 })] : []),
  ]

  it('fires above 15% aux share on ≥1M known tokens', () => {
    const f = byId(mk(800_000, 200_000)).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.aux_share).toBeCloseTo(0.2, 4)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(2 * 0.25 * (30 / 28), 2)
  })

  it('NULL query_source rows are excluded — legacy data cannot fabricate a finding', () => {
    expect(byId(mk(750_000, 150_000, 10_000_000)).get('aux-overhead')).toBeUndefined()
  })

  it('silent at the share boundary', () => {
    expect(byId(mk(850_000, 150_000)).get('aux-overhead')).toBeUndefined()
  })

  it("counts Claude Code's real conversation tokens as MAIN, not overhead", () => {
    const claude = [
      cell({ query_source: 'repl_main_thread', tokens: 800_000, cost_usd: 1 }),
      cell({ query_source: 'repl_main_thread:outputStyle:Concise', tokens: 500_000, cost_usd: 1 }),
      cell({ query_source: 'agent:custom', tokens: 500_000, cost_usd: 1 }),
      cell({ query_source: 'sdk', tokens: 200_000, cost_usd: 1 }),
      cell({ query_source: 'compact', tokens: 1_000_000, cost_usd: 8 }),
    ]
    const f = byId(claude).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.main_tokens).toBe(2_000_000)
    expect(f.evidence.aux_tokens).toBe(1_000_000)
    expect(f.evidence.aux_share).toBeCloseTo(1 / 3, 4)
  })

  it('publishes NOTHING when the main lane is empty (main = 0, aux > 0)', () => {
    const degenerate = [cell({ query_source: 'compact', tokens: 16_888_592_916, cost_usd: 13_396.81 })]
    expect(byId(degenerate).get('aux-overhead')).toBeUndefined()
  })

  it('publishes NOTHING when the main lane is below the denominator floor', () => {
    const nearlyDegenerate = [
      cell({ query_source: 'repl_main_thread', tokens: THRESHOLDS.AUX_MIN_MAIN_TOKENS - 1, cost_usd: 1 }),
      cell({ query_source: 'compact', tokens: 5_000_000, cost_usd: 40 }),
    ]
    expect(byId(nearlyDegenerate).get('aux-overhead')).toBeUndefined()
  })

  it('still fires on a GENUINE high-aux window once the main lane is real', () => {
    const genuine = [
      cell({ query_source: 'repl_main_thread', tokens: 2_000_000, cost_usd: 10 }),
      cell({ query_source: 'compact', tokens: 6_000_000, cost_usd: 40 }),
    ]
    const f = byId(genuine).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.main_tokens).toBe(2_000_000)
    expect(f.evidence.aux_share).toBeCloseTo(0.75, 4)
    expect(Number(f.estimated_monthly_savings_usd)).toBeGreaterThan(0)
  })
})

const sigCell = (over: Partial<SignalCell>): SignalCell => ({
  tool: 'copilot-cli',
  signal_name: 'tool_count',
  sample_count: 50,
  sum_value: 0,
  min_value: 0,
  max_value: 0,
  ...over,
})
const withAvg = (over: Partial<SignalCell> & { avg: number }): SignalCell => {
  const { avg, ...rest } = over
  const count = rest.sample_count ?? 50
  return sigCell({ ...rest, sample_count: count, sum_value: avg * count })
}
const sigById = (signalCells: SignalCell[]) =>
  new Map(detectFindings([], CATALOG, WILDCARD_LINES, signalCells).map((f) => [f.id, f]))

describe('tool-surface-bloat', () => {
  it('fires on high avg tool_count (informational, lever R7)', () => {
    const f = sigById([withAvg({ signal_name: 'tool_count', avg: 35, max_value: 41 })]).get('tool-surface-bloat')!
    expect(f).toBeDefined()
    expect(f.severity).toBe('low')
    expect(f.estimated_monthly_savings_usd).toBeNull()
    expect(f.related_levers).toEqual(['R7'])
    expect(f.evidence.avg_tool_count).toBeCloseTo(35, 1)
  })
  it('fires on high avg mcp_count alone', () => {
    expect(sigById([withAvg({ signal_name: 'mcp_count', avg: 8 })]).get('tool-surface-bloat')).toBeDefined()
  })
  it('silent below the tool threshold', () => {
    expect(sigById([withAvg({ signal_name: 'tool_count', avg: 20 })]).get('tool-surface-bloat')).toBeUndefined()
  })
  it('silent below the min-sample floor (too little data)', () => {
    expect(
      sigById([withAvg({ signal_name: 'tool_count', avg: 40, sample_count: 5 })]).get('tool-surface-bloat'),
    ).toBeUndefined()
  })
})

describe('context-saturation', () => {
  it('fires when BOTH peak and average are high (lever R2)', () => {
    const f = sigById([withAvg({ signal_name: 'ctx_pct', avg: 70, max_value: 96 })]).get('context-saturation')!
    expect(f).toBeDefined()
    expect(f.related_levers).toEqual(['R2'])
    expect(f.evidence.max_ctx_pct).toBe(96)
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })
  it('silent when peak is high but average is low (single outlier)', () => {
    expect(sigById([withAvg({ signal_name: 'ctx_pct', avg: 30, max_value: 96 })]).get('context-saturation')).toBeUndefined()
  })
  it('silent when average is high but peak never crosses the ceiling', () => {
    expect(sigById([withAvg({ signal_name: 'ctx_pct', avg: 70, max_value: 85 })]).get('context-saturation')).toBeUndefined()
  })
  it('an out-of-range max still FIRES (keys off raw value) but DISPLAYS clamped at 100', () => {
    const f = sigById([withAvg({ signal_name: 'ctx_pct', avg: 95, max_value: 140 })]).get('context-saturation')!
    expect(f).toBeDefined()
    expect(f.evidence.max_ctx_pct).toBe(100)
    expect(f.headline).not.toMatch(/140/)
  })
})

describe('turn-churn', () => {
  it('fires on high avg turn_count (lever R8, informational)', () => {
    const f = sigById([withAvg({ signal_name: 'turn_count', avg: 11, max_value: 22, sample_count: 30 })]).get('turn-churn')!
    expect(f).toBeDefined()
    expect(f.related_levers).toEqual(['R8'])
    expect(f.evidence.avg_turn_count).toBeCloseTo(11, 1)
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })
  it('silent below the churn threshold', () => {
    expect(sigById([withAvg({ signal_name: 'turn_count', avg: 4, sample_count: 30 })]).get('turn-churn')).toBeUndefined()
  })
})

describe('signal detectors integrate with the token findings', () => {
  it('signal findings (low) sort AFTER a $-bearing token medium', () => {
    const findings = detectFindings(
      [
        cell({ model: 'claude-fable-5', cost_usd: 500, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 50, tokens: 1 }),
      ],
      CATALOG,
      MODEL_LINES,
      [withAvg({ signal_name: 'tool_count', avg: 40, max_value: 50 })],
    )
    const ids = findings.map((f) => f.id)
    expect(ids).toContain('tool-surface-bloat')
    const firstMediumIdx = findings.findIndex((f) => f.severity === 'medium')
    const sigIdx = ids.indexOf('tool-surface-bloat')
    expect(firstMediumIdx).toBeGreaterThanOrEqual(0)
    expect(firstMediumIdx).toBeLessThan(sigIdx)
  })
})

describe('detectFindings ordering', () => {
  it('medium severity first, then estimate desc', () => {
    const findings = detectFindings(
      [
        cell({ model: 'claude-fable-5', cost_usd: 500, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 50, tokens: 1 }),
        cell({ token_type: 'cache-write', tokens: 3_000_000, cost_usd: 11.25 }),
        cell({ token_type: 'cache-read', tokens: 100_000, cost_usd: 0.03 }),
      ],
      CATALOG,
      WILDCARD_LINES,
    )
    expect(findings.length).toBeGreaterThanOrEqual(2)
    const sevRank = findings.map((f) => f.severity)
    expect([...sevRank].sort((a, b) => (a === b ? 0 : a === 'medium' ? -1 : 1))).toEqual(sevRank)
  })
})

describe('thinking-on-routine-work (lever R5)', () => {
  const month = (outputUsd: number, inputUsd: number) => [
    cell({ token_type: 'output', cost_usd: outputUsd, tokens: 1 }),
    cell({ token_type: 'input', cost_usd: inputUsd, tokens: 1 }),
  ]
  const find = (cells: InsightCell[], signals: SignalCell[] = []) =>
    detectFindings(cells, CATALOG, WILDCARD_LINES, signals).find((f) => f.id === 'thinking-on-routine-work')

  it('fires when the model output is 35% or more of conversation spend on short tasks, with its saving', () => {
    const f = find(month(60, 40), [withAvg({ signal_name: 'turn_count', avg: 3, sample_count: 30 })])!
    expect(f.related_levers).toEqual(['R5'])
    expect(f.evidence.output_share).toBe(0.6)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo((0.6 - 0.2) * 100 * 0.5 * THRESHOLDS.MONTHLY_SCALE, 2)
    expect(f.headline).toContain('60% of your conversation spend')
  })

  it('stays silent below the share, below the minimum spend, or on long multi-turn tasks', () => {
    expect(find(month(30, 70))).toBeUndefined()
    expect(find(month(30, 10))).toBeUndefined()
    expect(find(month(60, 40), [withAvg({ signal_name: 'turn_count', avg: 9, sample_count: 30 })])).toBeUndefined()
  })

  const cohort = { tier: 'frontier' as const, people: 24, median: 0.42, p75: 0.5 }
  const withPeers = (cells: InsightCell[], c = cohort) =>
    detectFindings(cells, CATALOG, WILDCARD_LINES, [], THRESHOLDS.MONTHLY_SCALE, c).find((f) => f.id === 'thinking-on-routine-work')

  it("a code-heavy person at their peers' typical output share does not fire", () => {
    expect(withPeers(month(45, 55))).toBeUndefined()
  })

  it('an outlier against peers on the same tier fires, and saves only the share above the peer median', () => {
    const f = withPeers(month(70, 30))!
    expect(f.evidence.compared_with_peers).toBe('yes')
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo((0.7 - 0.42) * 100 * 0.5 * THRESHOLDS.MONTHLY_SCALE, 2)
    expect(f.headline).toContain('try it off for routine edits')
  })

  it('subagent output is not counted as your conversation', () => {
    const cells = [...month(30, 70), ...month(500, 0).map((c) => ({ ...c, query_source: 'agent:Explore' }))]
    expect(detectFindings(cells, CATALOG, WILDCARD_LINES, []).find((f) => f.id === 'thinking-on-routine-work')).toBeUndefined()
  })

  it('with fewer than 10 peers it falls back to the absolute 35%', () => {
    expect(withPeers(month(45, 55), { ...cohort, people: 9 })).toBeDefined()
  })

  it('leaves background lanes out of the conversation spend', () => {
    expect(find([...month(20, 40), cell({ token_type: 'output', cost_usd: 200, query_source: 'compact' })])).toBeUndefined()
  })
})

describe('subagents-on-frontier (lever R9)', () => {
  const find = (cells: InsightCell[], lines = MODEL_LINES) => byId(cells, lines).get('subagents-on-frontier')
  const subagents = [
    cell({ query_source: 'agent:custom', model: 'claude-fable-5', cost_usd: 40 }),
    cell({ query_source: 'agent:Explore', model: 'claude-sonnet-4', cost_usd: 10 }),
    cell({ query_source: 'repl_main_thread', model: 'claude-sonnet-4', cost_usd: 500 }),
  ]

  it('fires when most subagent spend runs on frontier models, priced like model routing', () => {
    const f = find(subagents)!
    expect(f.related_levers).toEqual(['R9'])
    expect(f.evidence.frontier_share).toBe(0.8)
    expect(f.evidence.subagent_spend_usd).toBe('50.00')
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(40 * (1 - FABLE_RATIO) * 0.5 * (30 / 28), 2)
  })

  it('fires unpriced when the subagent model has no rate line of its own', () => {
    const f = find(subagents, WILDCARD_LINES)!
    expect(f.estimated_monthly_savings_usd).toBeNull()
    expect(f.evidence.unpriced_models).toBe('claude-fable-5')
  })

  it('stays silent when subagents already run lighter, or spend too little', () => {
    expect(find([cell({ query_source: 'agent:x', model: 'claude-fable-5', cost_usd: 10 }), cell({ query_source: 'agent:x', model: 'claude-haiku-4', cost_usd: 30 })])).toBeUndefined()
    expect(find([cell({ query_source: 'agent:x', model: 'claude-fable-5', cost_usd: 15 })])).toBeUndefined()
  })
})

describe('the catalogue rows for Copilot and Codex models, near misses included', () => {
  // why(invariant): the rows are read from the migration itself, so the test checks the catalogue that ships, not a copy of it.
  const sqlText = readFileSync(new URL('../../../drizzle/migrations/0256_finops_levers.sql', import.meta.url), 'utf8')
  const shipped: CatalogEntry[] = [
    ...sqlText.matchAll(/\('([^']+)',\s*'[^']*',\s*'[^']*',\s*'(frontier|workhorse|lightweight)',\s*(\d+)\)/g),
  ].map((m) => ({ model_pattern: m[1]!, tier: m[2] as CatalogEntry['tier'], sort_order: Number(m[3]) }))
  const catalog = [...CATALOG, ...shipped]

  it('reads all seven rows', () => {
    expect(shipped.map((r) => r.model_pattern)).toEqual(['-mini', '-nano', 'flash', 'gpt-4.1', 'gpt-6', 'o3', 'gemini'])
  })

  it.each([
    ['o3', 'frontier'],
    ['o3-mini', 'lightweight'],
    ['gpt-5-mini', 'lightweight'],
    ['gpt-4.1-nano', 'lightweight'],
    ['gpt-4.1', 'workhorse'],
    ['gpt-6', 'frontier'],
    ['gemini-2.5-flash', 'workhorse'],
    ['gemini-2.5-pro', 'frontier'],
    ['claude-opus-4', 'frontier'],
  ] as const)('%s is %s', (model, tier) => {
    expect(resolveTier(model, catalog)).toBe(tier)
  })

  it.each(['minimax-m1', 'gpt-4o', 'gpt-5', 'nanogpt-1', 'acme-coder-xl', 'o1', 'o-3'])('%s matches no row', (model) => {
    expect(resolveTier(model, catalog)).toBeNull()
  })
})

describe('OpenAI models are never priced at the model-less (Claude) rate line', () => {
  it.each(['gpt-5', 'GPT-4.1', 'o3', 'o4-mini', 'codex-mini-latest'])('%s has no wildcard price', (model) => {
    expect(blendedCostPerTurn(WILDCARD_LINES, model)).toBeNull()
  })

  it.each(['claude-opus-4', 'opus', 'omni-2', 'xgpt-5', 'my-codex', ' o'])('%s keeps the wildcard price (near miss)', (model) => {
    expect(blendedCostPerTurn(WILDCARD_LINES, model)).not.toBeNull()
  })
})

describe('the Claude models in use today have lines of their own on the default card (0260)', () => {
  // why(invariant): the lines and the tiers are read from the migrations themselves, so the test checks what ships, not a copy of it.
  const migration = (file: string) => readFileSync(new URL(`../../../drizzle/migrations/${file}`, import.meta.url), 'utf8')
  const shipped: RateLineLite[] = [
    ...migration('0260_current_claude_rate_lines.sql').matchAll(/\('(input|output|cache-read|cache-write)',\s*([\d.]+),\s*'([^']+)',\s*'[^']*'\)/g),
  ].map((m) => ({ unit: m[1]!, model: m[3]!, unit_qty: 1_000_000, unit_cost_usd: Number(m[2]) }))
  const catalog: CatalogEntry[] = [
    ...migration('0046_consumption_foundations.sql').matchAll(/\('([^']+)',\s*'[^']*',\s*'[^']*',\s*'(frontier|workhorse|lightweight)',\s*(\d+)\)/g),
  ].map((m) => ({ model_pattern: m[1]!, tier: m[2] as CatalogEntry['tier'], sort_order: Number(m[3]) }))
  const price = (model: string) => Object.fromEntries(shipped.filter((l) => l.model === model).map((l) => [l.unit, l.unit_cost_usd]))

  it('carries the list prices per 1M tokens, cache-write at the 5-minute price', () => {
    expect(shipped).toHaveLength(16)
    expect(price('claude-opus-5-5')).toEqual({ input: 4, output: 20, 'cache-read': 0.2, 'cache-write': 5 })
    expect(price('claude-sonnet-5-5')).toEqual({ input: 2, output: 10, 'cache-read': 0.1, 'cache-write': 2.5 })
    expect(price('claude-haiku-5-5')).toEqual({ input: 0.1, output: 0.5, 'cache-read': 0.01, 'cache-write': 0.125 })
    expect(price('claude-fable-5-2')).toEqual({ input: 8, output: 40, 'cache-read': 0.2, 'cache-write': 10 })
  })

  it.each([
    ['claude-fable-5-2', 'frontier'],
    ['claude-opus-5-5', 'frontier'],
    ['claude-sonnet-5-5', 'workhorse'],
    ['claude-haiku-5-5', 'lightweight'],
  ] as const)('%s is %s in the shipped catalogue', (model, tier) => {
    expect(resolveTier(model, catalog)).toBe(tier)
  })

  it('prices a move off Opus 5.5 and Fable 5.2, which the model-less lines alone leave unpriced', () => {
    const cells = [cell({ model: 'claude-opus-5-5', cost_usd: 100 }), cell({ model: 'claude-fable-5-2', cost_usd: 50 })]
    expect(priceFrontierMove(cells, WILDCARD_LINES).unpricedModels).toEqual(['claude-opus-5-5', 'claude-fable-5-2'])
    const move = priceFrontierMove(cells, [...WILDCARD_LINES, ...shipped])
    expect(move.unpricedModels).toEqual([])
    expect(move.pricedUsd).toBe(150)
    expect(move.workhorseModels).toEqual(['claude-sonnet-5-5'])
  })

  describe('the cheaper model a frontier move is priced against', () => {
    const OPUS_55 = 'anthropic:claude-code/claude-opus-5-5'
    const opus = [cell({ model: 'claude-opus-5-5', cost_usd: 100 })]
    const sonnet46 = ownLines('claude-sonnet-4-6', 3, 15, 0.3)

    it('is the newest Sonnet on the card, so Opus 5.5 to Sonnet 5.5 saves half, with Sonnet 4.6 still on the card', () => {
      const move = priceFrontierMove(opus, [...WILDCARD_LINES, ...sonnet46, ...shipped])
      expect(move.workhorseModels).toEqual(['claude-sonnet-5-5'])
      expect(move.gaps[OPUS_55]).toBeCloseTo(0.5, 9)
    })

    it('is the Sonnet 4.6 line on a card that has no newer Sonnet', () => {
      const move = priceFrontierMove(opus, [...WILDCARD_LINES, ...sonnet46, ...shipped.filter((l) => l.model !== 'claude-sonnet-5-5')])
      expect(move.workhorseModels).toEqual(['claude-sonnet-4-6'])
      expect(move.gaps[OPUS_55]).toBeCloseTo(1 - 0.0246 / 0.0324, 9)
    })

    it('falls back to the dearest Sonnet when no id carries a version', () => {
      const lines = [...WILDCARD_LINES, ...ownLines('claude-opus-5-5', 4, 20, 0.2), ...ownLines('claude-sonnet-lite', 2, 10, 0.1), ...ownLines('claude-sonnet-fast', 3, 15, 0.3)]
      const move = priceFrontierMove(opus, lines)
      expect(move.workhorseModels).toEqual(['claude-sonnet-fast'])
      expect(move.gaps[OPUS_55]).toBeCloseTo(1 - 0.0246 / 0.0324, 9)
    })

    it('takes a versioned Sonnet over a dearer one whose id carries no version', () => {
      const lines = [...WILDCARD_LINES, ...ownLines('claude-opus-5-5', 4, 20, 0.2), ...ownLines('claude-sonnet-fast', 3, 15, 0.3), ...ownLines('claude-sonnet-5-5', 2, 10, 0.1)]
      expect(priceFrontierMove(opus, lines).workhorseModels).toEqual(['claude-sonnet-5-5'])
    })

    it('finds a Sonnet by its family, so the older claude-3-7-sonnet-20250219 id competes by version and wins over Sonnet 3.5', () => {
      const lines = [...WILDCARD_LINES, ...ownLines('claude-opus-5-5', 4, 20, 0.2), ...ownLines('claude-sonnet-3-5', 3, 15, 0.3), ...ownLines('claude-3-7-sonnet-20250219', 2, 10, 0.1)]
      expect(priceFrontierMove(opus, lines).workhorseModels).toEqual(['claude-3-7-sonnet-20250219'])
    })

    it('never takes a non-Sonnet line that only sits beside a Sonnet on the card', () => {
      const lines = [...WILDCARD_LINES, ...ownLines('claude-opus-5-5', 4, 20, 0.2), ...ownLines('claude-haiku-5-5', 0.1, 0.5, 0.01)]
      expect(priceFrontierMove(opus, lines).workhorseModels).toEqual([])
    })
  })
})
