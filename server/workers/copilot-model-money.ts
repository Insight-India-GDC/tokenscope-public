import type { CopilotSurface } from '../../shared/usage/copilot-surface'
import { rawIsAppBilling } from '../reconciliation/billing-items-sql'
import { nonNegInt } from './provider-fact'

// why(provider): a billing item names its model and its price, so money booked under this cost type is measured per model; the migration's CHECK keys on this prefix.
export const COPILOT_BILLING_COST_TYPE_PREFIX = 'ai-credits-billed:'

export function billingCostType(surface: CopilotSurface): string {
  return `${COPILOT_BILLING_COST_TYPE_PREFIX}${surface}`
}

export interface BillingItemFacts {
  model: string
  amountUsd: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  hasTokens: boolean
}

const MICROS = 1_000_000
// why(invariant): the ledger holds six decimals; a day whose items differ from it by more than a cent is not explained by rounding, so it keeps the day-grain row.
const RESIDUAL_LIMIT_MICROS = 10_000

// why(provider): image token counts stay out of input and output: nothing in the repo or the wire captures says whether tokenInput already includes them, and adding them could overstate.
const TOKEN_FIELDS = ['tokenInput', 'tokenOutput', 'tokenCacheRead', 'tokenCacheWrite'] as const

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

function envelopes(raw: unknown): Record<string, unknown>[] {
  const list = Array.isArray(raw) ? raw : [raw]
  return list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
}

export function appBillingItems(raw: unknown): BillingItemFacts[] | null {
  if (!rawIsAppBilling(raw)) return null
  const out: BillingItemFacts[] = []
  let any = false
  for (const e of envelopes(raw)) {
    if (!Array.isArray(e.items)) continue
    any = true
    for (const item of e.items) {
      if (!item || typeof item !== 'object') return null
      const i = item as Record<string, unknown>
      const model = typeof i.model === 'string' ? i.model.trim() : ''
      if (model === '') return null
      out.push({
        model,
        amountUsd: num(i.grossAmount),
        input: nonNegInt(i.tokenInput),
        output: nonNegInt(i.tokenOutput),
        cacheRead: nonNegInt(i.tokenCacheRead),
        cacheWrite: nonNegInt(i.tokenCacheWrite),
        hasTokens: TOKEN_FIELDS.some((f) => typeof i[f] === 'number'),
      })
    }
  }
  return any ? out : null
}

// why(invariant): the metrics report's harness tokens are replaced only by a complete set, so one item without token counts keeps them.
export function billingTokensComplete(items: readonly BillingItemFacts[]): boolean {
  return items.length > 0 && items.every((i) => i.hasTokens)
}

// why(invariant): each model is its items' sum rounded to a micro-dollar and what rounding leaves goes to the largest model (ties by name), so the parts add to the ledger exactly and never depend on item order; null keeps the day-grain row.
export function allocateModelMoney(items: readonly BillingItemFacts[], ledgerUsd: number): Map<string, number> | null {
  if (!Number.isFinite(ledgerUsd) || ledgerUsd < 0) return null
  const exact = new Map<string, number>()
  for (const i of items) exact.set(i.model, (exact.get(i.model) ?? 0) + i.amountUsd * MICROS)
  const total = Math.round(ledgerUsd * MICROS)
  const parts = [...exact].map(([model, v]) => ({ model, micros: Math.round(v) })).sort((a, b) => a.model.localeCompare(b.model, 'en'))
  if (parts.length === 0) return null
  const residual = total - parts.reduce((n, p) => n + p.micros, 0)
  if (Math.abs(residual) > RESIDUAL_LIMIT_MICROS) return null
  const largest = parts.reduce((best, p) => (p.micros > best.micros ? p : best), parts[0]!)
  largest.micros += residual
  if (largest.micros < 0) return null
  return new Map(parts.filter((p) => p.micros > 0).map((p) => [p.model, p.micros / MICROS]))
}
