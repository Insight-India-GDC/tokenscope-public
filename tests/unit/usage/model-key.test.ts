import { describe, it, expect } from 'vitest'
import { canonicalModel } from '../../../shared/usage/model-key'

const OBSERVED: Array<[string, string]> = [
  ['GPT-6.1 Terra', 'gpt-6.1-terra'],
  ['GPT-6.1 Sol', 'gpt-6.1-sol'],
  ['GPT-6.2 Sol', 'gpt-6.2-sol'],
  ['Claude Opus 5.5', 'claude-opus-5-5'],
  ['claude-opus-5.5', 'claude-opus-5-5'],
  ['Claude Sonnet 5.5', 'claude-sonnet-5-5'],
  ['mai-code-2-flash', 'mai-code-2-flash'],
]

describe('canonicalModel', () => {
  it.each(OBSERVED)('%s is %s', (raw, key) => {
    expect(canonicalModel(raw).key).toBe(key)
    expect(canonicalModel(key).key).toBe(key)
  })
  it('keeps the Fusion tier as a qualifier and groups by the base model', () => {
    expect(canonicalModel('Fusion (High): Claude Opus 5.5')).toEqual({ key: 'claude-opus-5-5', label: null, qualifier: 'High' })
    expect(canonicalModel('Fusion (Standard): GPT-6.1 Terra')).toEqual({ key: 'gpt-6.1-terra', label: null, qualifier: 'Standard' })
  })
  it('code review stays its own key with its own label', () => {
    expect(canonicalModel('Code Review model')).toEqual({ key: 'copilot-code-review', label: 'Copilot code review', qualifier: null })
  })
  it('a date snapshot is the bare model, any other @ suffix is a different model', () => {
    expect(canonicalModel('claude-sonnet-5-5@20260301').key).toBe('claude-sonnet-5-5')
    expect(canonicalModel('claude-sonnet-5-5@beta').key).toBe('claude-sonnet-5-5@beta')
    expect(canonicalModel('gpt-6.1-terra@v2').key).toBe('gpt-6.1-terra@v2')
    expect(canonicalModel('claude-sonnet-5-5@beta').key).not.toBe(canonicalModel('claude-sonnet-5-5').key)
  })
})
