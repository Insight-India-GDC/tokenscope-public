import { describe, it, expect } from 'vitest'
import { decideCopilotDay, rawLogins, type DayLine, type DayRow } from '../../../server/reconciliation/copilot-day-groups'

const row = (id: string, key: string, logins: string[], over: Partial<DayRow> = {}): DayRow => ({
  id,
  key,
  logins,
  live: true,
  later: false,
  ...over,
})
const line = (key: string, logins: string[]): DayLine => ({ key, logins })

describe('rawLogins', () => {
  it('reads raw.login, lower-cased and trimmed', () => {
    expect(rawLogins({ login: ' Alice ' })).toEqual(['alice'])
  })
  it('reads each element of a merged (array) raw, once each', () => {
    expect(rawLogins([{ login: 'a' }, { login: 'B' }, { login: 'b' }])).toEqual(['a', 'b'])
  })
  it('names nobody for a raw without a login', () => {
    expect(rawLogins({ category: 'copilot_interactive' })).toEqual([])
    expect(rawLogins(null)).toEqual([])
    expect(rawLogins([{ login: '' }, 'x'])).toEqual([])
  })
})

describe('decideCopilotDay', () => {
  it('replaces an asserted login group: writes its lines and retires the keys it no longer reports', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a']), line('p|copilot_coding_agent', ['a'])],
      rows: [
        row('r1', 'p|copilot_interactive', ['a']),
        row('r2', 'p|copilot_code_review', ['a']),
        row('r3', 'p|copilot_coding_agent', ['a']),
      ],
      asserted: new Set(['a']),
    })
    expect(d.held).toBe(0)
    expect(d.replaced).toEqual([{ lines: [0, 1], retire: ['r2'], stamp: ['r1', 'r2', 'r3'] }])
  })

  it('a login corrected to no usage retires all its rows', () => {
    const d = decideCopilotDay({
      lines: [],
      rows: [row('r1', 'p|copilot_interactive', ['a']), row('r2', 'q|copilot_interactive', ['b'])],
      asserted: new Set(['a']),
    })
    expect(d.replaced).toEqual([{ lines: [], retire: ['r1'], stamp: ['r1'] }])
    expect(d.held).toBe(0)
  })

  it('holds a group when one of its logins is not asserted (two logins on one person)', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a'])],
      rows: [row('r1', 'p|copilot_interactive', ['a', 'b'])],
      asserted: new Set(['a']),
    })
    expect(d.replaced).toEqual([])
    expect(d.held).toBe(1)
  })

  it('links a line and a row by row key when they share no login (11a), and holds them together', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['l2'])],
      rows: [row('r1', 'p|copilot_interactive', ['l1'])],
      asserted: new Set(['l2']),
    })
    expect(d.replaced).toEqual([])
    expect(d.held).toBe(1)
  })

  it('moves a login from one person to another when every login is asserted', () => {
    const d = decideCopilotDay({
      lines: [line('b|copilot_interactive', ['l'])],
      rows: [row('r1', 'a|copilot_interactive', ['l'])],
      asserted: new Set(['l']),
    })
    expect(d.replaced).toEqual([{ lines: [0], retire: ['r1'], stamp: ['r1'] }])
  })

  it('holds a group whose login a later run wrote, live or superseded', () => {
    for (const live of [true, false]) {
      const d = decideCopilotDay({
        lines: [line('p|copilot_interactive', ['a'])],
        rows: [row('r1', 'p|copilot_interactive', ['a'], { live, later: true })],
        asserted: new Set(['a']),
      })
      expect(d.replaced).toEqual([])
      expect(d.held).toBe(1)
    }
  })

  it('a superseded row joins no group: it is never retired again and links nothing', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a'])],
      rows: [row('old', 'p|copilot_code_review', ['a'], { live: false })],
      asserted: new Set(['a']),
    })
    expect(d.replaced).toEqual([{ lines: [0], retire: [], stamp: ['old'] }])
  })

  it('leaves untouched a stored group the run says nothing about', () => {
    const d = decideCopilotDay({
      lines: [],
      rows: [row('r1', 'p|copilot_interactive', ['z'])],
      asserted: new Set(['a']),
    })
    expect(d).toEqual({ replaced: [], held: 0 })
  })

  it('holds a group whose person the adapter marked held, and counts untouched groups only when asked', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a'])],
      rows: [row('r1', 'q|copilot_interactive', ['z'])],
      asserted: new Set(['a']),
      heldTeammates: new Set(['p']),
      countUntouched: true,
    })
    expect(d).toEqual({ replaced: [], held: 2 })
  })

  it('stamps every row of a replaced group, unchanged and superseded ones too', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a'])],
      rows: [
        row('r1', 'p|copilot_interactive', ['a']),
        row('r2', 'p|copilot_code_review', ['a'], { live: false }),
        row('r3', 'q|copilot_interactive', ['z']),
      ],
      asserted: new Set(['a']),
    })
    expect(d.replaced).toEqual([{ lines: [0], retire: [], stamp: ['r1', 'r2'] }])
  })

  it('stamps the superseded rows of a login asserted with no usage, which form no group', () => {
    const d = decideCopilotDay({
      lines: [],
      rows: [row('r1', 'p|copilot_interactive', ['a'], { live: false }), row('r2', 'q|copilot_interactive', ['z'], { live: false })],
      asserted: new Set(['a']),
    })
    expect(d).toEqual({ replaced: [{ lines: [], retire: [], stamp: ['r1'] }], held: 0 })
  })

  it('does not stamp a quiet login whose day a later run wrote or whose person is held', () => {
    const later = decideCopilotDay({
      lines: [],
      rows: [row('r1', 'p|copilot_interactive', ['a'], { live: false }), row('r2', 'p|copilot_code_review', ['a'], { live: false, later: true })],
      asserted: new Set(['a']),
    })
    expect(later.replaced).toEqual([])
    const held = decideCopilotDay({
      lines: [],
      rows: [row('r1', 'p|copilot_interactive', ['a'], { live: false })],
      asserted: new Set(['a']),
      heldTeammates: new Set(['p']),
    })
    expect(held.replaced).toEqual([])
  })

  it('never retires a stored row that names no login', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_code_review', [])],
      rows: [row('r1', 'p|copilot_interactive', [])],
      asserted: new Set(),
    })
    expect(d.replaced).toEqual([{ lines: [0], retire: [], stamp: [] }])
  })

  it('a chain of shared logins and keys is one group', () => {
    const d = decideCopilotDay({
      lines: [line('p|copilot_interactive', ['a'])],
      rows: [row('r1', 'p|copilot_code_review', ['a', 'b']), row('r2', 'q|copilot_interactive', ['b', 'c'])],
      asserted: new Set(['a', 'b']),
    })
    expect(d.replaced).toEqual([])
    expect(d.held).toBe(1)
  })
})
