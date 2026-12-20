import { shiftUtcDay, utcMonthOf } from '../reports/clock'

export interface PreviewRateLine {
  unit: string
  unitQty: number
  unitCostUsd: number
  model: string | null
}

export interface PreviewCard {
  regionId: string | null
  couId?: string | null
  version: number
  fromTs: string | null
  toTs: string | null
  lines: readonly PreviewRateLine[]
}

export interface PreviewUsageRow {
  day: string
  regionId: string | null
  couId?: string | null
  model: string
  tokenType: string
  tokens: number
}

export interface PreviewDraft {
  regionId: string | null
  couId?: string | null
  lines: readonly PreviewRateLine[]
}

export interface PreviewLineRow {
  label: string
  model: string
  tokenType: string
  nowUsd: number
  newUsd: number
  changeUsd: number
}

export interface PreviewOther {
  count: number
  nowUsd: number
  newUsd: number
  changeUsd: number
}

export interface RateCardPreviewResult {
  month: string
  hasUsage: boolean
  nowUsd: number
  newUsd: number
  changeUsd: number
  changePct: number | null
  lines: PreviewLineRow[]
  other: PreviewOther | null
  unpricedNow: boolean
  unpricedNew: boolean
  notPriced: boolean
}

export const TOP_LINES = 3

// why(invariant): the estimate reads the last month whose every day has settled, so it never prices a month still filling in
export function previewMonth(settledThrough: string): string {
  return utcMonthOf(shiftUtcDay(`${utcMonthOf(shiftUtcDay(settledThrough, 1))}-01`, -1))
}

export function monthBounds(month: string): { start: string; nextStart: string } {
  const start = `${month}-01`
  const nextStart = shiftUtcDay(`${month}-28`, 4).slice(0, 7) + '-01'
  return { start, nextStart }
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export function monthName(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month
}

const TOKEN_WORDS: Record<string, string> = {
  input: 'input tokens',
  output: 'output tokens',
  'cache-read': 'cache reads',
  'cache-write': 'cache writes',
}

export function lineLabel(model: string, tokenType: string): string {
  return `${model}, ${TOKEN_WORDS[tokenType] ?? tokenType}`
}

// why(invariant): the same rule the costing worker applies: an exact model line wins over the any-model line, no line means no price
export function priceTokens(
  lines: readonly PreviewRateLine[],
  tokenType: string,
  model: string,
  tokens: number,
): number | null {
  const candidates = lines.filter((l) => l.unit === tokenType)
  const line = candidates.find((l) => l.model === model) ?? candidates.find((l) => l.model === null)
  if (!line || !Number.isFinite(line.unitQty) || line.unitQty === 0) return null
  return (tokens / line.unitQty) * line.unitCostUsd
}

function covers(card: PreviewCard, day: string): boolean {
  const at = `${day}T00:00:00Z`
  return (card.fromTs === null || card.fromTs <= at) && (card.toTs === null || at < card.toTs)
}

function tier(card: PreviewCard): number {
  if (card.couId) return 2
  return card.regionId !== null ? 1 : 0
}

// why(invariant): the costing worker's precedence: the usage's Business Unit card, then its region's card, then the organisation card; a higher version wins inside a tier
export function cardsInForce(
  cards: readonly PreviewCard[],
  day: string,
  regionId: string | null,
  couId: string | null = null,
): PreviewCard[] {
  const fits = cards
    .filter((c) => {
      if (!covers(c, day)) return false
      if (c.couId) return couId !== null && c.couId === couId
      return c.regionId === null || c.regionId === regionId
    })
    .sort((a, b) => tier(b) - tier(a) || b.version - a.version)
  return fits.filter((c, i) => i === 0 || tier(fits[i - 1]!) !== tier(c))
}

export function cardInForce(
  cards: readonly PreviewCard[],
  day: string,
  regionId: string | null,
  couId: string | null = null,
): PreviewCard | null {
  return cardsInForce(cards, day, regionId, couId)[0] ?? null
}

// why(invariant): the costing worker's fallback: a card with no rate for the token type leaves it to the next card down, so the preview totals what the worker will charge.
export function priceFromCards(
  chain: readonly PreviewCard[],
  tokenType: string,
  model: string,
  tokens: number,
): number | null {
  for (const card of chain) {
    const usd = priceTokens(card.lines, tokenType, model, tokens)
    if (usd !== null) return usd
  }
  return null
}

interface Cell {
  model: string
  tokenType: string
  nowUsd: number
  newUsd: number
}

export function buildPreview(input: {
  month: string
  usage: readonly PreviewUsageRow[]
  cards: readonly PreviewCard[]
  draft: PreviewDraft
  notPriced?: boolean
}): RateCardPreviewResult {
  const cells = new Map<string, Cell>()
  let unpricedNow = false
  let unpricedNew = false
  // why(invariant): the draft is a new version in its own tier, so it prices a day exactly where it would outrank the card in force
  const draftCard: PreviewCard = {
    regionId: input.draft.regionId,
    couId: input.draft.couId ?? null,
    version: Number.POSITIVE_INFINITY,
    fromTs: null,
    toTs: null,
    lines: input.draft.lines,
  }
  const withDraft = [...input.cards, draftCard]
  const winners = new Map<string, { inForce: PreviewCard[]; withDraft: PreviewCard[] }>()
  for (const row of input.usage) {
    if (!(row.tokens > 0)) continue
    const rowCou = row.couId ?? null
    const scope = `${row.day}|${row.regionId ?? ''}|${rowCou ?? ''}`
    let won = winners.get(scope)
    if (!won) {
      won = {
        inForce: cardsInForce(input.cards, row.day, row.regionId, rowCou),
        withDraft: cardsInForce(withDraft, row.day, row.regionId, rowCou),
      }
      winners.set(scope, won)
    }
    const nowUsd = priceFromCards(won.inForce, row.tokenType, row.model, row.tokens)
    const newUsd = priceFromCards(won.withDraft, row.tokenType, row.model, row.tokens)
    if (nowUsd === null) unpricedNow = true
    if (newUsd === null) unpricedNew = true
    const key = `${row.model}\u0000${row.tokenType}`
    const cell = cells.get(key) ?? { model: row.model, tokenType: row.tokenType, nowUsd: 0, newUsd: 0 }
    cell.nowUsd += nowUsd ?? 0
    cell.newUsd += newUsd ?? 0
    cells.set(key, cell)
  }

  const all: PreviewLineRow[] = [...cells.values()].map((c) => ({
    label: lineLabel(c.model, c.tokenType),
    model: c.model,
    tokenType: c.tokenType,
    nowUsd: c.nowUsd,
    newUsd: c.newUsd,
    changeUsd: c.newUsd - c.nowUsd,
  }))
  all.sort((a, b) => Math.abs(b.changeUsd) - Math.abs(a.changeUsd) || b.nowUsd - a.nowUsd || a.label.localeCompare(b.label, 'en-US'))

  const nowUsd = all.reduce((s, l) => s + l.nowUsd, 0)
  const newUsd = all.reduce((s, l) => s + l.newUsd, 0)
  const moved = all.filter((l) => Math.abs(l.changeUsd) >= 0.005).slice(0, TOP_LINES)
  const lines = all.length <= TOP_LINES ? all : moved
  const rest = all.filter((l) => !lines.includes(l))
  const other: PreviewOther | null =
    rest.length === 0
      ? null
      : {
          count: rest.length,
          nowUsd: rest.reduce((s, l) => s + l.nowUsd, 0),
          newUsd: rest.reduce((s, l) => s + l.newUsd, 0),
          changeUsd: rest.reduce((s, l) => s + l.changeUsd, 0),
        }
  return {
    month: input.month,
    hasUsage: all.length > 0,
    nowUsd,
    newUsd,
    changeUsd: newUsd - nowUsd,
    changePct: nowUsd > 0 ? ((newUsd - nowUsd) / nowUsd) * 100 : null,
    lines,
    other,
    unpricedNow,
    unpricedNew,
    notPriced: input.notPriced === true,
  }
}

export function previewUsd(n: number): string {
  const abs = Math.abs(n)
  const body = abs >= 100 ? Math.round(abs).toLocaleString('en-US') : abs.toFixed(2)
  return `$${body}`
}

export function previewChange(n: number): string {
  if (Math.abs(n) < 0.005) return 'no change'
  return `${n < 0 ? '-' : '+'}${previewUsd(n)}`
}

export function leadParts(r: Pick<RateCardPreviewResult, 'nowUsd' | 'newUsd' | 'changeUsd' | 'changePct'>): {
  newText: string
  nowText: string
  changeText: string
} {
  const newText = previewUsd(r.newUsd)
  const nowText = previewUsd(r.nowUsd)
  if (Math.abs(r.changeUsd) < 0.005) return { newText, nowText, changeText: 'the same' }
  const dir = r.changeUsd < 0 ? 'less' : 'more'
  const amount = r.changePct === null ? previewUsd(r.changeUsd) : `${Math.abs(r.changePct).toFixed(1)}%`
  return { newText, nowText, changeText: `${amount} ${dir}` }
}

export interface RateCardPreviewResponse {
  estimate: true
  today: string
  settled_through: string
  month: string
  has_usage: boolean
  now_usd: number
  new_usd: number
  change_usd: number
  change_pct: number | null
  lines: { label: string; model: string; token_type: string; now_usd: number; new_usd: number; change_usd: number }[]
  other: { count: number; now_usd: number; new_usd: number; change_usd: number } | null
  unpriced_now: boolean
  unpriced_new: boolean
  not_priced: boolean
}
