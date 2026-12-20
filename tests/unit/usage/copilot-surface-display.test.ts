import { describe, it, expect } from 'vitest'
import { daySurfaceParts, surfacesUsedLabel } from '../../../shared/usage/copilot-surface'
import { surfaceOf } from '../../../server/usage/untagged-worklist'
import { surfaceBreakdown } from '../../../server/mcp/assistant-work'

describe('daySurfaceParts', () => {
  it('names a code review day and nothing else when no surfaces are listed', () => {
    expect(daySurfaceParts({ tool: 'copilot-cli', surface: 'code-review' })).toEqual({ title: 'Code review', used: null })
  })

  it('gives the coding agent no sub-title, since its tool already says it', () => {
    expect(daySurfaceParts({ tool: 'copilot-agent', surface: 'coding-agent' }).title).toBeNull()
  })

  it('lists the surfaces used in App mode in the order given, with no surface title beside them', () => {
    expect(daySurfaceParts({ tool: 'copilot-cli', surface: 'interactive', surfaces_used: ['interactive', 'code-review'] })).toEqual({
      title: null,
      used: 'used: CLI / IDE, Code review',
    })
    expect(daySurfaceParts({ tool: 'copilot-cli', surface: 'interactive', surfaces_used: ['code-review'] }).title).toBeNull()
  })

  it('counts an App-mode day under the surfaces it used and never prices it per surface', () => {
    const day = (over: Record<string, unknown>) => ({ cost_usd: '7.00', ...over }) as never
    const out = surfaceBreakdown({
      unaccounted: [
        day({ surface: 'interactive', surfaces_used: ['code-review'] }),
        day({ surface: 'code-review', cost_usd: '3.00' }),
      ],
    })
    expect(out.provider_day_surfaces).toEqual([{ surface: 'code-review', label: 'Code review', provider_days: 1, cost_usd: '3.00' }])
    expect(out.provider_day_surfaces_used).toEqual([{ surface: 'code-review', label: 'Code review', provider_days: 1 }])
  })

  it('says nothing for a tool with no surface', () => {
    expect(daySurfaceParts({ tool: 'claude-code' })).toEqual({ title: null, used: null })
  })

  it('joins labels', () => {
    expect(surfacesUsedLabel(['code-review', 'coding-agent'])).toBe('Code review, Coding agent')
  })
})

describe('surfaceOf', () => {
  it('only Copilot tools carry a surface on the wire', () => {
    expect(surfaceOf({ tool: 'claude-code', surface: 'interactive', surfaces_used: null })).toEqual({})
    expect(surfaceOf({ tool: 'copilot-cli', surface: 'code-review', surfaces_used: null })).toEqual({ surface: 'code-review' })
  })

  it('keeps a non-null surfaces_used, an empty one included, because it marks an App-mode day', () => {
    expect(surfaceOf({ tool: 'copilot-cli', surface: 'interactive', surfaces_used: ['interactive', 'code-review'] })).toEqual({
      surface: 'interactive',
      surfaces_used: ['interactive', 'code-review'],
    })
    expect(surfaceOf({ tool: 'copilot-cli', surface: 'interactive', surfaces_used: [] })).toEqual({ surface: 'interactive', surfaces_used: [] })
  })

  it('an App-mode day with no usage flags gets no surface title and no per-surface price', () => {
    expect(daySurfaceParts({ tool: 'copilot-cli', surface: 'interactive', surfaces_used: [] })).toEqual({ title: null, used: null })
    const out = surfaceBreakdown({ unaccounted: [{ cost_usd: '7.00', surface: 'interactive', surfaces_used: [] }] } as never)
    expect(out.provider_day_surfaces).toBeUndefined()
  })
})
