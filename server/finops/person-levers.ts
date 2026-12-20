import {
  ANOMALY_DAY,
  DOLLAR_LEVERS,
  FINDING_DOLLAR_LEVER,
  PRACTICE_LEVERS,
  type DollarLever,
  type PracticeLever,
} from '../../shared/finops/levers'
import { classifyQuerySource } from '../../shared/usage/query-source'
import {
  arithmeticSavings,
  frontierGapsOf,
  frontierPriceKey,
  isOwnConversation,
  resolveTier,
  type CatalogEntry,
  type Finding,
  type InsightCell,
} from '../usage/insights'

export type LeverDollars = Record<DollarLever, number>

export interface ToolModelSavings {
  spend: number
  levers: LeverDollars
  combined: number
}

export interface PersonKpiInputs {
  promptTokens: number
  cacheReadTokens: number
  classifiedUsd: number
  frontierUsd: number
  activeDays: number
  daySpends: number[]
  anomalyUsd: number
}

export interface PersonLevers {
  spendUsd: number
  levers: LeverDollars
  combined: number
  practiceLevers: PracticeLever[]
  byToolModel: Map<string, ToolModelSavings>
  kpi: PersonKpiInputs
}

export function zeroLevers(): LeverDollars {
  return { R1: 0, R9: 0, R2: 0, R5: 0, R4: 0, R3: 0 }
}

export function toolModelKey(tool: string, model: string): string {
  return `${tool}\u0000${model}`
}

type RowWeight = (cell: InsightCell, tier: CatalogEntry['tier'] | null) => number

const isSubagent = (c: InsightCell) =>
  (c.query_source ?? '').trim().toLowerCase().startsWith('agent:')

const findingOf = (findings: Finding[], lever: DollarLever) =>
  findings.find((f) => FINDING_DOLLAR_LEVER[f.id] === lever)

const gapOf = (gaps: Record<string, number>, c: InsightCell) => {
  const key = frontierPriceKey(c.tool, c.model)
  return Object.hasOwn(gaps, key) ? gaps[key]! : 0
}
const one = (test: boolean) => (test ? 1 : 0)

// why(invariant): each weight marks the row set its detector prices in server/usage/insights.ts, so a lever's saving spread over these rows adds back to the detector's own figure; R1 and R9 weight each cell by the gap of its own (card, model) as their finding priced it, so a project on a model with no gap, or no rate line, gets no share.
function leverWeights(findings: Finding[]): Record<DollarLever, RowWeight> {
  const r1 = frontierGapsOf(findingOf(findings, 'R1'))
  const r9 = frontierGapsOf(findingOf(findings, 'R9'))
  return {
    R1: (c, tier) => (tier === 'frontier' ? gapOf(r1, c) : 0),
    R9: (c, tier) => (tier === 'frontier' && isSubagent(c) ? gapOf(r9, c) : 0),
    R2: (c) => one(c.token_type === 'cache-write'),
    R5: (c) => one(c.token_type === 'output' && isOwnConversation(c.query_source)),
    R4: (c) => one(classifyQuerySource(c.query_source) === 'aux'),
    R3: (c) => one(c.token_type === 'input'),
  }
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function anomalySpend(daySpends: number[]): number {
  const typical = median(daySpends)
  return daySpends
    .filter((d) => d >= ANOMALY_DAY.minUsd && d > ANOMALY_DAY.overMedian * typical)
    .reduce((a, d) => a + d, 0)
}

export function practiceLeversOf(findings: Finding[]): PracticeLever[] {
  const held = new Set<string>()
  for (const f of findings) {
    const own = FINDING_DOLLAR_LEVER[f.id]
    if (own) held.add(own)
    for (const r of f.related_levers) held.add(r)
  }
  return PRACTICE_LEVERS.filter((l) => held.has(l))
}

export function personLevers(
  cells: InsightCell[],
  catalog: CatalogEntry[],
  findings: Finding[],
  monthlyScale: number,
): PersonLevers {
  const tiers = new Map<string, CatalogEntry['tier'] | null>()
  const tierOf = (model: string) => {
    if (!tiers.has(model)) tiers.set(model, resolveTier(model, catalog))
    return tiers.get(model) ?? null
  }

  const highByLever = zeroLevers()
  for (const f of findings) {
    const lever = FINDING_DOLLAR_LEVER[f.id]
    const high = arithmeticSavings(f)
    if (lever && high !== null && high > 0) highByLever[lever] = high
  }

  const weightOf = leverWeights(findings)
  const eligible = zeroLevers()
  for (const c of cells) {
    const tier = tierOf(c.model)
    for (const lever of DOLLAR_LEVERS) eligible[lever] += c.cost_usd * weightOf[lever](c, tier)
  }
  const fraction = zeroLevers()
  for (const lever of DOLLAR_LEVERS) {
    const base = eligible[lever] * monthlyScale
    fraction[lever] = base > 0 ? Math.max(0, highByLever[lever] / base) : 0
  }

  const levers = zeroLevers()
  const byToolModel = new Map<string, ToolModelSavings>()
  // why(invariant): a day with usage counts as active even when it cost nothing, so a zero-rate day lowers the mean and the anomaly baseline; a cell the disowned-session subtraction emptied (no tokens, no cost) is not usage.
  const byDay = new Map<string, number>()
  let combined = 0
  let spendUsd = 0
  const kpi = { promptTokens: 0, cacheReadTokens: 0, classifiedUsd: 0, frontierUsd: 0 }
  for (const c of cells) {
    spendUsd += c.cost_usd
    if (c.tokens > 0 || c.cost_usd > 0) byDay.set(c.day, (byDay.get(c.day) ?? 0) + c.cost_usd)
    const tier = tierOf(c.model)
    // why(invariant): every prompt token counts in the cache KPI's denominator, cache writes included, so a write-heavy window shows its poor reuse.
    if (c.token_type === 'input' || c.token_type === 'cache-read' || c.token_type === 'cache-write')
      kpi.promptTokens += c.tokens
    if (c.token_type === 'cache-read') kpi.cacheReadTokens += c.tokens
    if (tier) {
      kpi.classifiedUsd += c.cost_usd
      if (tier === 'frontier') kpi.frontierUsd += c.cost_usd
    }

    const key = toolModelKey(c.tool, c.model)
    const tm = byToolModel.get(key) ?? { spend: 0, levers: zeroLevers(), combined: 0 }
    tm.spend += c.cost_usd
    let best = 0
    for (const lever of DOLLAR_LEVERS) {
      const weight = weightOf[lever](c, tier)
      if (!fraction[lever] || !weight) continue
      const saving = c.cost_usd * monthlyScale * Math.min(1, fraction[lever] * weight)
      levers[lever] += saving
      tm.levers[lever] += saving
      best = Math.max(best, saving)
    }
    combined += best
    tm.combined += best
    byToolModel.set(key, tm)
  }

  const daySpends = [...byDay.values()]
  return {
    spendUsd,
    levers,
    combined,
    practiceLevers: practiceLeversOf(findings),
    byToolModel,
    kpi: { ...kpi, activeDays: daySpends.length, daySpends, anomalyUsd: anomalySpend(daySpends) },
  }
}

export function projectLevers(
  person: Pick<PersonLevers, 'byToolModel'>,
  personSpendByToolModel: Map<string, number>,
  projectSpendByToolModel: Map<string, number>,
): { spendUsd: number; levers: LeverDollars; combined: number } {
  const levers = zeroLevers()
  let combined = 0
  let spendUsd = 0
  for (const [key, spend] of projectSpendByToolModel) {
    spendUsd += spend
    const savings = person.byToolModel.get(key)
    const total = personSpendByToolModel.get(key) ?? 0
    if (!savings || total <= 0) continue
    const share = Math.min(1, spend / total)
    for (const lever of DOLLAR_LEVERS) levers[lever] += savings.levers[lever] * share
    combined += savings.combined * share
  }
  return { spendUsd, levers, combined }
}
