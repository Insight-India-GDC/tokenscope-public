import { M365_COPILOT_TOOL } from './microsoft-surface'

import { CODEX_LABEL, CODEX_TOOL } from './openai-surface'

export const AI_TOOL_CLASSES = ['claude', 'github-copilot', 'm365-copilot', CODEX_TOOL, 'other'] as const
export type AiToolClass = (typeof AI_TOOL_CLASSES)[number]

export const AI_TOOL_LABEL: Record<AiToolClass, string> = {
  claude: 'Claude',
  'github-copilot': 'GitHub Copilot',
  'm365-copilot': 'Microsoft 365 Copilot',
  [CODEX_TOOL]: CODEX_LABEL,
  other: 'Other tools',
}

export function aiToolClassOf(tool: string): AiToolClass {
  if (tool === CODEX_TOOL) return CODEX_TOOL
  if (tool === M365_COPILOT_TOOL) return 'm365-copilot'
  if (tool.startsWith('claude')) return 'claude'
  if (tool.startsWith('copilot')) return 'github-copilot'
  return 'other'
}

export interface MyAiToolSpend {
  tool: AiToolClass
  spend_usd: string
  credits?: string
  unpriced_credits?: string
  // why(invariant): true whenever any credit (Microsoft 365 Copilot) or token (Codex) is unpriced, however few; the rounded unpriced_credits string can read "0" for a fraction of a credit and must not decide it.
  unpriced?: boolean
  included_usd?: string | null
}

export interface MyAiProjectRow {
  project_id: string | null
  code: string | null
  display_name: string | null
  total_usd: string
  by_tool: Array<{ tool: AiToolClass; usd: string; unpriced?: boolean }>
}

export interface MyAiBudgetBody {
  month: string
  today: string
  tools: MyAiToolSpend[]
  total_usd: string
  where_it_went: MyAiProjectRow[]
  window: { from: string; to: string; is_month: boolean; month: string | null }
}

export interface LeftFigure {
  limitUsd: number
  usedUsd: number
  leftUsd: number
  overUsd: number
  pct: number
}

export function leftFigure(limitUsd: number | null | undefined, usedUsd: number): LeftFigure | null {
  if (limitUsd == null || !Number.isFinite(limitUsd) || limitUsd <= 0) return null
  const used = Math.max(0, usedUsd)
  return {
    limitUsd,
    usedUsd: used,
    leftUsd: Math.max(0, limitUsd - used),
    overUsd: Math.max(0, used - limitUsd),
    pct: Math.min(100, Math.round((used / limitUsd) * 100)),
  }
}
