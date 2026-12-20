import { describe, it, expect } from 'vitest'
import { pickStretchForRow, placedFields, type StretchWire } from '../../../server/work/place'
import { applySessionWork } from '../../../server/work/join'
import { resolveFrom } from '../../../server/work/set-work'
import { sourceRefusal } from '../../../server/work/settings'
import { matchUseCase } from '../../../server/work/vocabulary'
import type { WorkSourceSettings } from '../../../shared/work/stretch'

interface Vals {
  claudeSessionId?: string
  tsEvent?: Date
  activity?: string | null
  useCase?: string | null
  workItem?: string | null
  workSource?: string | null
}

const at = (iso: string) => new Date(iso).getTime()
const stretch = (over: Partial<StretchWire>): StretchWire => ({
  activity: 'Development',
  useCase: null,
  workItem: 'widgets#1566',
  source: 'orchestrator',
  fromMs: at('2026-12-12T10:00:00Z'),
  ...over,
})

describe('pickStretchForRow', () => {
  const dev = stretch({ activity: 'Development' })
  const review = stretch({ activity: 'Review', fromMs: at('2026-12-12T11:00:00Z') })
  const rework = stretch({ activity: 'Rework', fromMs: at('2026-12-12T12:00:00Z') })

  it('takes the latest stretch that started at or before the row', () => {
    const all = [dev, review, rework]
    expect(pickStretchForRow(all, at('2026-12-12T10:30:00Z'))?.activity).toBe('Development')
    expect(pickStretchForRow(all, at('2026-12-12T11:00:00Z'))?.activity).toBe('Review')
    expect(pickStretchForRow(all, at('2026-12-12T13:00:00Z'))?.activity).toBe('Rework')
  })

  it('finds none for a row before the first stretch, so it keeps the session activity', () => {
    expect(pickStretchForRow([dev, review], at('2026-12-12T09:59:59Z'))).toBeUndefined()
    expect(pickStretchForRow([], at('2026-12-12T09:59:59Z'))).toBeUndefined()
  })

  it('lets the later of two stretches with the same start win', () => {
    const a = stretch({ activity: 'Design' })
    const b = stretch({ activity: 'Development' })
    expect(pickStretchForRow([a, b], a.fromMs)?.activity).toBe('Development')
  })
})

describe('placedFields', () => {
  it('puts the stretch on the row when the session has no manual activity', () => {
    expect(placedFields(stretch({ useCase: 'bug fix' }), null)).toEqual({
      activity: 'Development',
      useCase: 'bug fix',
      workItem: 'widgets#1566',
      workSource: 'orchestrator',
    })
  })

  it('keeps the person whole-session activity over a non-person stretch and drops the use case', () => {
    for (const source of ['orchestrator', 'assistant', 'detection'] as const) {
      expect(placedFields(stretch({ source, useCase: 'bug fix' }), 'Research')).toMatchObject({
        activity: 'Research',
        useCase: null,
        workItem: 'widgets#1566',
        workSource: source,
      })
    }
  })

  it('lets a person stretch win over the manual activity', () => {
    expect(placedFields(stretch({ source: 'person', useCase: 'bug fix' }), 'Research')).toMatchObject({
      activity: 'Development',
      useCase: 'bug fix',
    })
  })
})

describe('applySessionWork', () => {
  const SESSION = '9a1e0000-0000-4000-8000-0000000c5e55'
  const row = (iso: string, activity: string | null = 'Telemetry') => ({
    values: { claudeSessionId: SESSION, tsEvent: new Date(iso), activity } as Vals,
  })

  it('stamps each row from the stretch holding its timestamp and leaves earlier rows alone', () => {
    const rows = [row('2026-12-12T09:00:00Z'), row('2026-12-12T10:30:00Z'), row('2026-12-12T11:30:00Z')]
    const work = {
      manual: new Map<string, string>(),
      stretches: new Map([
        [SESSION, [stretch({}), stretch({ activity: 'Review', fromMs: at('2026-12-12T11:00:00Z'), useCase: 'PR review' })]],
      ]),
    }
    applySessionWork(rows, work)
    expect(rows.map((r) => r.values.activity)).toEqual(['Telemetry', 'Development', 'Review'])
    expect(rows.map((r) => r.values.workItem)).toEqual([undefined, 'widgets#1566', 'widgets#1566'])
    expect(rows[2]!.values.useCase).toBe('PR review')
  })

  it('without a stretch behaves as before: the manual activity replaces the emitted one', () => {
    const rows = [row('2026-12-12T09:00:00Z')]
    applySessionWork(rows, { manual: new Map([[SESSION, 'Research']]), stretches: new Map() })
    expect(rows[0]!.values.activity).toBe('Research')
    expect(rows[0]!.values.workSource).toBeUndefined()
  })
})

describe('resolveFrom', () => {
  const now = new Date('2026-12-12T14:00:00Z')

  it('defaults to now', () => {
    expect(resolveFrom(undefined, now, null)).toEqual(now)
  })

  it('reads a small future as skew and sets it to now; refuses a far one', () => {
    expect(resolveFrom('2026-12-12T14:03:00Z', now, null)).toEqual(now)
    expect(() => resolveFrom('2026-12-12T14:10:00Z', now, null)).toThrow()
  })

  it('never starts before a later stretch a racing call set while this one waited on the lock', () => {
    const later = new Date('2026-12-12T14:00:02Z')
    expect(resolveFrom(undefined, now, later)).toEqual(later)
    expect(resolveFrom('2026-12-12T14:01:00Z', now, later)).toEqual(later)
    expect(resolveFrom(undefined, now, new Date('2026-12-12T13:00:00Z'))).toEqual(now)
  })

  it('allows a backdate of a day and refuses more', () => {
    expect(resolveFrom('2026-12-12T13:30:00Z', now, null).toISOString()).toBe('2026-12-12T13:30:00.000Z')
    expect(() => resolveFrom('2026-12-11T13:59:00Z', now, null)).toThrow()
  })

  it('refuses a from before the last change and names that instant', () => {
    const last = new Date('2026-12-12T13:45:00Z')
    let detail = ''
    try {
      resolveFrom('2026-12-12T13:30:00Z', now, last)
    } catch (e) {
      detail = (e as { data: { detail: string } }).data.detail
    }
    expect(detail).toContain('2026-12-12T13:45:00.000Z')
    expect(resolveFrom('2026-12-12T13:45:00Z', now, last)).toEqual(last)
  })
})

describe('sourceRefusal', () => {
  const settings = (assistant: [boolean, boolean], detection: [boolean, boolean]): WorkSourceSettings => ({
    assistant: { org_on: assistant[0], opted_out: assistant[1], effective: assistant[0] && !assistant[1] },
    detection: { org_on: detection[0], opted_out: detection[1], effective: detection[0] && !detection[1] },
  })

  it('refuses an automatic source the admin switch has off, then one the person opted out of', () => {
    const s = settings([false, false], [true, true])
    expect(sourceRefusal(s, 'assistant')).toBe('source-off')
    expect(sourceRefusal(s, 'detection')).toBe('opted-out')
  })

  it('never refuses person or orchestrator', () => {
    const s = settings([false, true], [false, true])
    expect(sourceRefusal(s, 'person')).toBeNull()
    expect(sourceRefusal(s, 'orchestrator')).toBeNull()
  })
})

describe('matchUseCase', () => {
  it('returns the vocabulary spelling, case-insensitively, and null for an unknown label', () => {
    expect(matchUseCase(['Bug fix', 'New feature'], ' BUG FIX ')).toBe('Bug fix')
    expect(matchUseCase(['Bug fix'], 'refactor')).toBeNull()
  })
})
