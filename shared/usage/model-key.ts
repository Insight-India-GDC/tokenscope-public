export interface CanonicalModel {
  key: string
  label: string | null
  qualifier: string | null
}

export const COPILOT_CODE_REVIEW_MODEL_KEY = 'copilot-code-review'
const COPILOT_CODE_REVIEW_LABEL = 'Copilot code review'
const FUSION = /^fusion\s*\(([^)]+)\)\s*:\s*(.+)$/i

// why(provider): GitHub billing names a model by display name ("GPT-6.1 Terra", "Fusion (High): Claude Opus 5.5") where OTel and the rest of the lane use ids ("gpt-6.1-terra", "claude-opus-5-5"); the id is the key, and Claude ids spell a version with dashes.
// why(invariant): only a date snapshot ("@20260301") is the same model as its bare id; any other suffix after @ names a different version and stays in the key.
export function canonicalModel(raw: string): CanonicalModel {
  const fusion = FUSION.exec(raw.trim())
  const qualifier = fusion ? fusion[1]!.trim() : null
  const base = fusion ? fusion[2]!.trim() : raw.trim()
  if (/^code review model$/i.test(base)) return { key: COPILOT_CODE_REVIEW_MODEL_KEY, label: COPILOT_CODE_REVIEW_LABEL, qualifier }
  let key = base.toLowerCase().replace(/@\d{8}$/, '').replace(/[\s_]+/g, '-')
  if (key.startsWith('claude')) key = key.replace(/(\d)\.(?=\d)/g, '$1-')
  return { key, label: null, qualifier }
}
