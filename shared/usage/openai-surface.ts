import { z } from 'zod'
import type { ProviderSurfaceAdapter } from './lanes'

export const CODEX_TOOL = 'codex'
export const CODEX_LABEL = 'OpenAI Codex'
export const OPENAI_LANE = 'openai'
export const CODEX_THREAD_QUERY_SOURCE = 'codex-thread-usage'
export const CODEX_MIXED_MODELS = 'codex-mixed-models'

export function codexLowerBoundUsd(usd: number): number {
  return Math.floor(Math.round(usd * 1_000_000) / 10_000) / 100
}
export const CodexCostSourceSchema = z.enum(['native-usd', 'estimated-usd'])
export type CodexCostSource = z.infer<typeof CodexCostSourceSchema>

export const CodexPricingSchema = z.enum([
  'estimated', 'partial-estimate', 'rate-unavailable', 'native-usd', 'estimated-usd',
  'mixed', 'partial-reported',
])
export type CodexPricing = z.infer<typeof CodexPricingSchema>

export const CODEX_PRICING_LABEL: Record<CodexPricing, string> = {
  'native-usd': 'Codex-reported usage',
  'estimated-usd': 'Codex-estimated usage',
  estimated: 'Rate-card estimate',
  'partial-estimate': 'Partial rate-card estimate',
  'rate-unavailable': 'Unavailable',
  'mixed': 'Combined Codex and estimated usage',
  'partial-reported': 'Some Codex usage is unpriced',
}

export interface CodexProviderRemainder {
  source: 'api-reconciled'
  cost_usd: string | null
  credits: string | null
  tokens: number | null
}

export const openaiSurfaceAdapter = {
  provider: OPENAI_LANE,
  lanes: [{ id: OPENAI_LANE, label: CODEX_LABEL, tools: [CODEX_TOOL] }],
} as const satisfies ProviderSurfaceAdapter
