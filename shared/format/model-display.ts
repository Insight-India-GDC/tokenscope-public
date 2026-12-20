import { CODEX_MIXED_MODELS } from '../usage/openai-surface'
import { COPILOT_CODE_REVIEW_MODEL_KEY } from '../usage/model-key'

export type ModelFamily = 'fable' | 'opus' | 'sonnet' | 'haiku' | 'gpt' | 'other'

export interface ModelDisplay {
  label: string
  family: ModelFamily
}

const CLAUDE_FAMILIES: ReadonlyArray<{ key: Exclude<ModelFamily, 'gpt' | 'other'>; name: string }> = [
  { key: 'fable', name: 'Fable' },
  { key: 'opus', name: 'Opus' },
  { key: 'sonnet', name: 'Sonnet' },
  { key: 'haiku', name: 'Haiku' },
]

function versionAfter(segments: string[], familyIdx: number): string {
  const nums: string[] = []
  for (const seg of segments.slice(familyIdx + 1)) {
    if (!/^\d+$/.test(seg)) break
    if (seg.length >= 8) break
    nums.push(seg)
  }
  return nums.join('.')
}

function versionBefore(segments: string[], familyIdx: number): string {
  return segments.slice(1, familyIdx).filter((s) => /^\d+$/.test(s) && s.length < 8).join('.')
}

export function modelDisplay(modelId: string): ModelDisplay {
  // why(provider): Vertex AI names a Claude model with an @date suffix (claude-sonnet-4-6@20250929), which is no part of its version.
  const id = (modelId || '').toLowerCase().trim().replace(/@.*$/, '')
  if (!id) return { label: '—', family: 'other' }
  if (id === CODEX_MIXED_MODELS) return { label: 'Codex · mixed models', family: 'other' }
  if (id === COPILOT_CODE_REVIEW_MODEL_KEY) return { label: 'Copilot code review', family: 'other' }

  const claudeIdx = id.indexOf('claude')
  if (claudeIdx >= 0) {
    const segments = id.slice(claudeIdx).split('-')
    for (const fam of CLAUDE_FAMILIES) {
      const idx = segments.indexOf(fam.key)
      if (idx >= 0) {
        const v = versionAfter(segments, idx) || versionBefore(segments, idx)
        return { label: v ? `${fam.name} ${v}` : fam.name, family: fam.key }
      }
    }
  }

  const gpt = /(?:^|[./:])gpt[-_]?([a-z0-9.-]*)/.exec(id)
  if (gpt) {
    const parts = (gpt[1] ?? '').split('-').filter(Boolean)
    let n = 0
    while (n < parts.length && /^[\d.]+[a-z]?$/.test(parts[n]!) && parts[n]!.length < 4) n++
    const version = parts.slice(0, n).join('.').replace(/\.$/, '')
    const names = parts.slice(n).filter((p) => !/^\d+$/.test(p)).map((p) => p[0]!.toUpperCase() + p.slice(1))
    const head = version ? `GPT-${version}` : 'GPT'
    return { label: names.length ? `${head} ${names.join(' ')}` : head, family: 'gpt' }
  }

  return { label: modelId, family: 'other' }
}

export function mergeByModelLabel<T>(
  rows: readonly T[],
  id: (r: T) => string,
  usd: (r: T) => number,
): { label: string; value: number; rawIds: string[] }[] {
  const byLabel = new Map<string, { label: string; value: number; rawIds: string[] }>()
  for (const r of rows) {
    const label = modelDisplay(id(r)).label
    const hit = byLabel.get(label)
    if (hit) {
      hit.value += usd(r)
      if (!hit.rawIds.includes(id(r))) hit.rawIds.push(id(r))
    } else byLabel.set(label, { label, value: usd(r), rawIds: [id(r)] })
  }
  return [...byLabel.values()].sort((a, b) => b.value - a.value)
}

export interface ModelSlice {
  model: string
  tokens: number
  cost_usd: string
}

export function dominantModel(byModel: ModelSlice[]): { model: string; share: number } | null {
  if (!byModel.length) return null
  const totalCost = byModel.reduce((a, m) => a + Number(m.cost_usd), 0)
  const totalTokens = byModel.reduce((a, m) => a + m.tokens, 0)
  const top = byModel[0]!
  const share =
    totalCost > 0
      ? Number(top.cost_usd) / totalCost
      : totalTokens > 0
        ? top.tokens / totalTokens
        : 1
  return { model: top.model, share }
}

export function modelMixTitle(byModel: ModelSlice[]): string {
  const totalCost = byModel.reduce((a, m) => a + Number(m.cost_usd), 0)
  return byModel
    .map((m) => {
      const pct = totalCost > 0 ? Math.round((Number(m.cost_usd) / totalCost) * 100) : null
      return `${modelDisplay(m.model).label}${pct != null ? ` · ${pct}%` : ''} · $${m.cost_usd}`
    })
    .join('\n')
}

export function useModelDisplay() {
  return { modelDisplay, dominantModel, modelMixTitle }
}
