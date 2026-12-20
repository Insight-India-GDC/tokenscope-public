import { COPILOT_AGENT_TOOL } from './github-surface'

export const COPILOT_SURFACES = ['interactive', 'code-review', 'coding-agent'] as const

export type CopilotSurface = (typeof COPILOT_SURFACES)[number]

export const COPILOT_SURFACE_LABELS: Record<CopilotSurface, string> = {
  interactive: 'CLI / IDE',
  'code-review': 'Code review',
  'coding-agent': 'Coding agent',
}

export function surfaceForCategory(category: string): CopilotSurface {
  if (category === 'copilot_code_review') return 'code-review'
  if (category === 'copilot_coding_agent') return 'coding-agent'
  return 'interactive'
}

// why(provider): users-1-day names the surfaces a person used but prices only the person, so labels are evidence of use, never a split.
export function metricsSurfaces(record: unknown): CopilotSurface[] {
  if (!record || typeof record !== 'object') return []
  const r = record as Record<string, unknown>
  const used = (...keys: string[]) => keys.some((k) => r[k] === true)
  const out: CopilotSurface[] = []
  if (used('used_cli', 'used_chat', 'used_agent', 'used_copilot_app')) out.push('interactive')
  if (used('used_copilot_code_review_active', 'used_copilot_code_review_passive')) out.push('code-review')
  if (used('used_copilot_coding_agent', 'used_copilot_cloud_agent')) out.push('coding-agent')
  return out
}

export function surfacesUsedLabel(surfaces: readonly CopilotSurface[]): string {
  return surfaces.map((s) => COPILOT_SURFACE_LABELS[s]).join(', ')
}

export function daySurfaceParts(d: {
  tool: string
  surface?: CopilotSurface
  surfaces_used?: readonly CopilotSurface[]
}): { title: string | null; used: string | null } {
  const used = d.surfaces_used && d.surfaces_used.length > 0 ? `used: ${surfacesUsedLabel(d.surfaces_used)}` : null
  // why(provider): an App-mode day (surfaces_used present, even empty) is stored under one surface but prices the person, so its labels stand alone and no surface title is drawn.
  const title = !d.surfaces_used && d.surface && d.tool !== COPILOT_AGENT_TOOL ? COPILOT_SURFACE_LABELS[d.surface] : null
  return { title, used }
}
