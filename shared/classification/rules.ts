import { z } from 'zod'
import { ACTIVITY_LABEL_MAX, NO_CONTROL_CHARS_RE, displayText } from '../schemas/display-text'

export const CLASSIFICATION_FIELDS = ['tool', 'command', 'path', 'branch', 'commit'] as const
export type ClassificationField = (typeof CLASSIFICATION_FIELDS)[number]

export const CLASSIFICATION_MATCH_TYPES = ['exact', 'prefix', 'glob'] as const
export type ClassificationMatchType = (typeof CLASSIFICATION_MATCH_TYPES)[number]

export const MAX_CLASSIFICATION_RULES = 200
export const CLASSIFICATION_PATTERN_MAX = 200
export const CLASSIFICATION_USE_CASE_MAX = 64
export const CLASSIFICATION_WILDCARDS_MAX = 8

export const CLASSIFICATION_FIELD_LABEL: Record<ClassificationField, string> = {
  tool: 'Tool the assistant used',
  command: 'Command',
  path: 'File path',
  branch: 'Branch name',
  commit: 'Commit subject',
}

export const CLASSIFICATION_MATCH_LABEL: Record<ClassificationMatchType, string> = {
  exact: 'is exactly',
  prefix: 'starts with',
  glob: 'matches',
}

// why(invariant): a rule must never hang a client, so no regular expression is accepted: these characters are regex syntax, and `*`, `**` and `?` are the only wildcards, for a glob only.
const REGEX_METACHARACTERS = /[()[\]{}|^$+\\]/

export function patternProblem(matchType: ClassificationMatchType, pattern: string): string | null {
  if (pattern.trim() === '') return 'Enter a pattern.'
  if (pattern.length > CLASSIFICATION_PATTERN_MAX)
    return `Use at most ${CLASSIFICATION_PATTERN_MAX} characters.`
  if (!NO_CONTROL_CHARS_RE.test(pattern)) return 'Use printable characters only.'
  const bad = REGEX_METACHARACTERS.exec(pattern)
  if (bad)
    return `"${bad[0]}" is not allowed: a rule is an exact text, a prefix or a glob, never a regular expression.`
  if (matchType !== 'glob') {
    return /[*?]/.test(pattern)
      ? 'Wildcards (* and ?) belong to a glob: change the match to "matches".'
      : null
  }
  if (/\*{3,}/.test(pattern)) return 'Use * or **, not three stars in a row.'
  const wildcards = pattern.match(/\*\*|\*|\?/g)?.length ?? 0
  if (wildcards > CLASSIFICATION_WILDCARDS_MAX)
    return `Use at most ${CLASSIFICATION_WILDCARDS_MAX} wildcards in one pattern.`
  if (wildcards === 0)
    return 'A glob needs a wildcard (*, ** or ?); use "is exactly" for plain text.'
  return null
}

export const ClassificationRuleBody = z
  .object({
    field: z.enum(CLASSIFICATION_FIELDS),
    match_type: z.enum(CLASSIFICATION_MATCH_TYPES),
    pattern: z.string().min(1).max(CLASSIFICATION_PATTERN_MAX),
    activity: displayText(ACTIVITY_LABEL_MAX, { trim: true }),
    use_case: displayText(CLASSIFICATION_USE_CASE_MAX, { trim: true }).nullable().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const problem = patternProblem(b.match_type, b.pattern)
    if (problem) ctx.addIssue({ code: 'custom', path: ['pattern'], message: problem })
  })
export type ClassificationRuleBody = z.infer<typeof ClassificationRuleBody>

export const ClassificationRuleOrderBody = z
  .object({ ids: z.array(z.string().uuid()).min(1).max(MAX_CLASSIFICATION_RULES) })
  .strict()
export type ClassificationRuleOrderBody = z.infer<typeof ClassificationRuleOrderBody>

export const ClassificationSwitchBody = z
  .object({ action: z.enum(['on-now', 'keep-off']) })
  .strict()
export type ClassificationSwitchBody = z.infer<typeof ClassificationSwitchBody>

export type ClassificationRuleWire = {
  field: ClassificationField
  match_type: ClassificationMatchType
  pattern: string
  activity: string
  use_case: string | null
}

export type ClassificationRuleRow = ClassificationRuleWire & { id: string }

export type ClassificationHealthTool = 'claude-code' | 'copilot'

export interface ClassificationHealthRow {
  tool: ClassificationHealthTool
  spend_usd: number
  with_project_usd: number
  with_activity_usd: number
  placed_share: number | null
  classified_share: number | null
  late_drops: number
}

export interface ClassificationHealth {
  from: string
  through: string
  targets: { placed: number; classified: number }
  tools: ClassificationHealthRow[]
}

export const CLASSIFICATION_HEALTH_DAYS = 30
export const CLASSIFICATION_TARGETS = { placed: 0.8, classified: 0.6 } as const

export const CLASSIFICATION_TOOL_LABEL: Record<ClassificationHealthTool, string> = {
  'claude-code': 'Claude Code',
  copilot: 'Copilot',
}
