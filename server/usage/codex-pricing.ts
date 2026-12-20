import { sql } from 'drizzle-orm'
import type { CodexPricing } from '../../shared/usage/openai-surface'

export const codexMissingRate = sql`ar.metadata->>'cost_availability' = 'rate-unavailable'`
export const codexNativeUsd = sql`ar.metadata->>'codex_cost_source' = 'native-usd'`
export const codexEstimatedUsd = sql`ar.metadata->>'codex_cost_source' = 'estimated-usd'`
export const codexCreditEstimate = sql`(sum((ar.metadata->>'openai_credit_micros')::numeric) / 1000000)::text`

export function codexPricing(
  estimated: boolean,
  missing: boolean,
  nativeUsd = false,
  estimatedUsd = false,
): CodexPricing | undefined {
  if (nativeUsd || estimatedUsd) {
    if (missing) return 'partial-reported'
    if (estimated || (nativeUsd && estimatedUsd)) return 'mixed'
    return nativeUsd ? 'native-usd' : 'estimated-usd'
  }
  if (missing) return estimated ? 'partial-estimate' : 'rate-unavailable'
  if (estimated) return 'estimated'
}

// why(invariant): a rollup row's unpriced tokens come from its own count (0258); a row written before that column reads zero there, so a row with tokens and no dollars still counts whole, and nothing reads as priced that did before.
export function rollupUnpricedTokens(alias: string) {
  const a = sql.raw(alias)
  return sql`(CASE WHEN ${a}.cost_usd = 0 AND ${a}.tokens > 0 THEN ${a}.tokens ELSE LEAST(${a}.unpriced_tokens, ${a}.tokens) END)`
}
