import { describe, it, expect } from 'vitest'
import { budgetStepsOf, buildOutlook, closedMonthFrame, monthBudgetUsd, resolveOutlookFrame, resolveRangeFrame, type OutlookFrame } from '../../../server/projects/outlook'
import { buildBudgetHistory, type PoolAllocationHistory } from '../../../server/projects/budget-replay'

const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas migration' }
const OPEN = { from: '2026-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z' }
const REQUEST = { viaRequest: true, askedBy: 'Priya Nair', approvedBy: 'Sam Lee' }

const baseline = (amountUsd: number, range: { from: string | null; to: string | null } = OPEN, updates: PoolAllocationHistory['updates'] = []): PoolAllocationHistory => ({
  id: 'base',
  kind: 'baseline',
  initial: { amountUsd, ...range },
  addedAt: null,
  addedBy: null,
  updates,
})
const topUp = (id: string, amountUsd: number, addedAt: string, range: { from: string | null; to: string | null } = OPEN, who = REQUEST, updates: PoolAllocationHistory['updates'] = []): PoolAllocationHistory => ({
  id,
  kind: 'top-up',
  initial: { amountUsd, ...range },
  addedAt,
  addedBy: who,
  updates,
})

const FACTS = { createdDay: '2026-07-01', endDay: null, firstSpendDay: null, ended: false }
const build = (history: PoolAllocationHistory[], frame: OutlookFrame, today: string, budget = 1000, facts = FACTS) =>
  buildOutlook({
    project: PROJECT,
    facts,
    frame,
    today,
    settledThrough: today,
    reads: { daily: new Map([[frame.from, 100]]), budgetUsd: budget, budgetHistory: history, kinds: [], tools: [], dollarsIncomplete: null },
    pending: null,
  })
const steps = (o: ReturnType<typeof build>) => o.chart.budget_changes?.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])

describe('buildOutlook: the budget line replayed from each allocation history', () => {
  const dec = resolveOutlookFrame({ ...FACTS, createdDay: '2026-12-01' }, '2026-12-20')
  const decBuild = (history: PoolAllocationHistory[], budget = 2500) => build(history, dec, '2026-12-20', budget, { ...FACTS, createdDay: '2026-12-01' })

  it('steps the line at the top-up and names the day, amount, asker and approver', () => {
    const o = decBuild([baseline(2000), topUp('t', 500, '2026-12-12T09:00:00.000Z')])
    expect(o.chart.budget_usd).toBe(2500)
    expect(o.chart.budget_start_usd).toBe(2000)
    expect(o.chart.budget_changes).toEqual([
      { day: '2026-12-12', x: 11, label: 'Dec 12', kind: 'top-up', amount_usd: '500.00', budget_after_usd: '2500.00', via: 'request', asked_by: 'Priya Nair', approved_by: 'Sam Lee' },
    ])
    expect(o.chart.aria_label).toContain('budget that changed once')
  })

  it('says a direct top-up had no asker instead of inventing one', () => {
    const o = decBuild([baseline(2000), topUp('t', 500, '2026-12-12T09:00:00.000Z', OPEN, { viaRequest: false, askedBy: 'Someone', approvedBy: 'Sam Lee' })])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ via: 'direct', asked_by: null, approved_by: 'Sam Lee' })
  })

  it('steps for an in-place edit of the baseline, down as well as up', () => {
    const edits = [
      { at: '2026-12-05T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 2400, ...OPEN } },
      { at: '2026-12-09T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 2250, ...OPEN } },
    ]
    const o = decBuild([baseline(2000, OPEN, edits)], 2250)
    expect(o.chart.budget_start_usd).toBe(2000)
    expect(steps(o)).toEqual([
      ['2026-12-05', 'edit', '400.00', '2400.00'],
      ['2026-12-09', 'edit', '-150.00', '2250.00'],
    ])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: null, approved_by: 'Sam Lee' })
    expect(o.chart.aria_label).toContain('changed 2 times')
  })

  it('looks exactly as before with no top-up or edit', () => {
    expect(decBuild([baseline(2000)], 2000).chart).not.toHaveProperty('budget_changes')
    expect(decBuild([], 0).chart).not.toHaveProperty('budget_start_usd')
  })

  it('replays a closed August from what it was, and draws it flat when a September raise over August makes its budget end elsewhere', () => {
    const history = [baseline(1000), topUp('a', 500, '2026-08-10T09:00:00.000Z'), topUp('s', 500, '2026-09-05T09:00:00.000Z')]
    const r = budgetStepsOf(history, closedMonthFrame('2026-08'))
    expect(r.startUsd).toBe(1000)
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([['2026-08-10', 'top-up', '500.00', '1500.00']])
    const o = build(history, closedMonthFrame('2026-08'), '2026-12-20', 2000)
    expect(o.chart.budget_usd).toBe(2000)
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart).not.toHaveProperty('budget_changes')
  })

  it('shows a top-up approved 6 Aug that ended 9 Aug when August is viewed on 11 Aug', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' })], resolveOutlookFrame(FACTS, '2026-08-11'), '2026-08-11')
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-09', 'ended', '-500.00', '1000.00'],
    ])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: 'Priya Nair', approved_by: 'Sam Lee' })
    expect(o.chart.budget_changes?.[1]).toMatchObject({ asked_by: null, approved_by: null })
  })

  it('a budget whose last day is the frame\'s last day counts through it and is no step', () => {
    const o = build([baseline(1000, { from: '2026-09-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' })], closedMonthFrame('2026-12'), '2027-01-02')
    expect(o.chart.budget_changes ?? []).toHaveLength(0)
    expect(o.chart.budget_usd).toBe(1000)
  })

  it('starts at 1500 for a top-up made 20 Jul that ends 9 Aug, with one ended step', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-07-20T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' })], closedMonthFrame('2026-08'), '2026-08-11')
    expect(o.chart.budget_start_usd).toBe(1500)
    expect(steps(o)).toEqual([['2026-08-09', 'ended', '-500.00', '1000.00']])
  })

  it('replays a top-up ending 25 Aug once when August is viewed on 11 Aug, and draws August flat at the $1,500 it counts all month', () => {
    const history = [baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-25T00:00:00.000Z' })]
    const r = budgetStepsOf(history, resolveOutlookFrame(FACTS, '2026-08-11'))
    expect(r.startUsd).toBe(1000)
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
    const o = build(history, resolveOutlookFrame(FACTS, '2026-08-11'), '2026-08-11', 1500)
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart).not.toHaveProperty('budget_changes')
  })

  it('keeps the step line of a top-up approved 10 May that runs past the month, the marker at its day', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-05-10T09:00:00.000Z')], closedMonthFrame('2026-05'), '2026-06-05', 1500)
    expect(o.chart.budget_usd).toBe(1500)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([['2026-05-10', 9, 'top-up', '500.00', '1500.00']])
  })

  it('draws May flat at $1,500 with no markers for a top-up ending 15 May, which the month counts whole', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-05-02T09:00:00.000Z', { from: OPEN.from, to: '2026-05-15T00:00:00.000Z' })], closedMonthFrame('2026-05'), '2026-06-05', 1500)
    expect(o.chart.budget_usd).toBe(1500)
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart).not.toHaveProperty('budget_changes')
    expect(o.chart.aria_label).toContain('against a $1,500 budget.')
  })

  it('does not add up expired top-ups across a project range', () => {
    const facts = { createdDay: '2026-07-01', endDay: '2026-09-30', firstSpendDay: null, ended: true }
    const frame = resolveOutlookFrame(facts, '2026-12-20')
    const ended = (id: string, at: string, to: string) => topUp(id, 500, at, { from: OPEN.from, to })
    const r = budgetStepsOf([baseline(1000, { from: OPEN.from, to: '2026-10-01T00:00:00.000Z' }), ended('a', '2026-07-12T09:00:00.000Z', '2026-07-20T00:00:00.000Z'), ended('b', '2026-08-12T09:00:00.000Z', '2026-08-20T00:00:00.000Z')], frame)
    expect(r.startUsd).toBe(1000)
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-07-12', 'top-up', '500.00', '1500.00'],
      ['2026-07-20', 'ended', '-500.00', '1000.00'],
      ['2026-08-12', 'top-up', '500.00', '1500.00'],
      ['2026-08-20', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('leaves a September-only top-up out of August', () => {
    const sept = topUp('s', 700, '2026-09-05T09:00:00.000Z', { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' })
    const aug = build([baseline(1000), sept], closedMonthFrame('2026-08'), '2026-12-20', 1000)
    expect(aug.chart).not.toHaveProperty('budget_changes')
    const withRaise = build([baseline(1000), sept, topUp('a', 300, '2026-08-10T09:00:00.000Z')], closedMonthFrame('2026-08'), '2026-12-20', 1300)
    expect(withRaise.chart.budget_start_usd).toBe(1000)
    expect(steps(withRaise)).toEqual([['2026-08-10', 'top-up', '300.00', '1300.00']])
  })

  it('moves the end when a range is extended with no change of amount', () => {
    const extension = [{ at: '2026-08-08T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-25T00:00:00.000Z' } }]
    const r = budgetStepsOf([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' }, REQUEST, extension)], resolveOutlookFrame(FACTS, '2026-08-11'))
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('revives a top-up that had already ended when its range is extended', () => {
    const revive = [{ at: '2026-08-12T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-25T00:00:00.000Z' } }]
    const r = budgetStepsOf([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' }, REQUEST, revive)], resolveOutlookFrame(FACTS, '2026-08-13'))
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-09', 'ended', '-500.00', '1000.00'],
      ['2026-08-12', 'edit', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('still draws the steps when the baseline has already expired and the budget now reads 0', () => {
    const range = { from: OPEN.from, to: '2026-08-15T00:00:00.000Z' }
    const o = build([baseline(1000, range), topUp('t', 500, '2026-08-06T09:00:00.000Z', range)], resolveOutlookFrame(FACTS, '2026-08-20'), '2026-08-20', 0)
    expect(o.chart.budget_usd).toBeNull()
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-15', 'ended', '-1500.00', '0.00'],
    ])
  })
})

describe('buildOutlook: over several months the budget line rises month by month', () => {
  const q4 = resolveRangeFrame('2026-10-01', '2026-12-31')
  const FROM_JUNE = { from: '2026-06-16T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' }
  const Q4 = { from: '2026-10-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' }
  const OPEN_ENDS = { from: null, to: null }
  const juneToAug = { createdDay: '2026-06-16', endDay: '2026-08-31', firstSpendDay: null, ended: false }

  it("steps up by each month's amount to the frame budget, the top-up marker at the month it takes effect", () => {
    const o = build([baseline(1000, FROM_JUNE), topUp('t', 500, '2026-10-10T09:00:00.000Z', Q4)], q4, '2027-01-05', 4500)
    expect(o.chart.budget_usd).toBe(4500)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1500 },
      { x: 31, usd: 3000 },
      { x: 61, usd: 4500 },
    ])
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart.budget_changes).toEqual([
      { day: '2026-10-10', x: 0, month: '2026-10', label: 'Oct 10, 2026', kind: 'top-up', amount_usd: '500.00', budget_after_usd: '1500.00', via: 'request', asked_by: 'Priya Nair', approved_by: 'Sam Lee' },
    ])
    expect(o.chart.aria_label).toContain('against a $4,500 budget that changed once')
  })

  it('puts a change made in November at November 1, with open-ended ranges counted every month', () => {
    const o = build([baseline(1000, OPEN_ENDS), topUp('t', 500, '2026-11-12T09:00:00.000Z', { from: '2026-11-01T00:00:00.000Z', to: null })], q4, '2027-01-05', 4000)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1000 },
      { x: 31, usd: 2500 },
      { x: 61, usd: 4000 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind, c.amount_usd, c.budget_after_usd, c.asked_by])).toEqual([['2026-11-12', 31, 'top-up', '500.00', '1500.00', 'Priya Nair']])
  })

  it('starts a frame that begins mid-month at x 0, counts a mid-month end in full and marks it the month after', () => {
    const o = build([baseline(1000, FROM_JUNE), topUp('t', 500, '2026-07-05T09:00:00.000Z', { from: '2026-07-01T00:00:00.000Z', to: '2026-07-20T00:00:00.000Z' })], resolveOutlookFrame(juneToAug, '2026-08-20'), '2026-08-20', 3500, juneToAug)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1000 },
      { x: 15, usd: 2500 },
      { x: 46, usd: 3500 },
    ])
    expect(steps(o)).toEqual([
      ['2026-07-05', 'top-up', '500.00', '1500.00'],
      ['2026-07-20', 'ended', '-500.00', '1000.00'],
    ])
    expect(o.chart.budget_changes?.map((c) => c.x)).toEqual([15, 46])
  })

  it('leaves out the month a range ends at the first instant of, and marks the end in that month', () => {
    const o = build([baseline(1000, { from: FROM_JUNE.from, to: '2026-08-01T00:00:00.000Z' })], resolveOutlookFrame(juneToAug, '2026-08-20'), '2026-08-20', 2000, juneToAug)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1000 },
      { x: 15, usd: 2000 },
      { x: 46, usd: 2000 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind])).toEqual([['2026-08-01', 46, 'ended']])
  })

  it("drops a mid-month end in the frame's last month, which counts it in full", () => {
    const o = build([baseline(1000, { from: '2026-10-01T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' })], q4, '2027-01-05', 3000)
    expect(o.chart.budget_running?.at(-1)).toEqual({ x: 61, usd: 3000 })
    expect(o.chart).not.toHaveProperty('budget_changes')
  })

  it('draws the flat line with no running line and no markers when the history does not add up to the frame budget', () => {
    const o = build([baseline(1000, FROM_JUNE), topUp('t', 500, '2026-10-10T09:00:00.000Z', Q4)], q4, '2027-01-05', 5000)
    expect(o.chart.budget_usd).toBe(5000)
    expect(o.chart).not.toHaveProperty('budget_running')
    expect(o.chart).not.toHaveProperty('budget_changes')
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart.aria_label).toContain('against a $5,000 budget.')
  })

  it('keeps a one-month frame on the step line of the amount in force', () => {
    const o = build([baseline(1000, OPEN_ENDS), topUp('t', 500, '2026-12-12T09:00:00.000Z')], closedMonthFrame('2026-12'), '2027-01-05', 1500)
    expect(o.chart).not.toHaveProperty('budget_running')
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => c.x)).toEqual([11])
  })
})

describe('monthBudgetUsd: one month of budget, baselines never added up', () => {
  const base = (id: string, amountUsd: number, from: string | null, to: string | null, createdAt?: string): PoolAllocationHistory => ({
    id, kind: 'baseline', initial: { amountUsd, from, to }, addedAt: null, addedBy: null, ...(createdAt ? { createdAt } : {}), updates: [],
  })
  const MAY15 = '2026-05-15T00:00:00.000Z'

  it('takes the baseline that starts latest in the month: $50 to 15 May then $50 from 15 May is $50', () => {
    expect(monthBudgetUsd([base('a', 50, null, MAY15), base('b', 50, MAY15, null)], '2026-05')).toBe(50)
  })

  it('reads $1,000 then $1,500 from 15 May as $1,500 for May, $1,000 for April and $1,500 for June', () => {
    const h = [base('a', 1000, null, MAY15), base('b', 1500, MAY15, null)]
    expect([monthBudgetUsd(h, '2026-04'), monthBudgetUsd(h, '2026-05'), monthBudgetUsd(h, '2026-06')]).toEqual([1000, 1500, 1500])
  })

  it('breaks a tie of starts by the baseline created latest, and adds every top-up touching the month', () => {
    const top: PoolAllocationHistory = { id: 't', kind: 'top-up', initial: { amountUsd: 300, from: MAY15, to: '2026-05-20T00:00:00.000Z' }, addedAt: MAY15, addedBy: null, updates: [] }
    const h = [base('new', 900, '2026-05-01T00:00:00.000Z', null, '2026-05-02T00:00:00.000Z'), base('old', 700, '2026-05-01T00:00:00.000Z', null, '2026-04-20T00:00:00.000Z'), top]
    expect(monthBudgetUsd(h, '2026-05')).toBe(1200)
    expect(monthBudgetUsd(h, '2026-06')).toBe(900)
  })
})

describe('buildOutlook: a new baseline from mid-May over April to June', () => {
  it('counts May at the new $1,500, not $2,500, with the edit marker at the start of May', () => {
    const MAY15 = '2026-05-15T00:00:00.000Z'
    const old: PoolAllocationHistory = { ...baseline(1000, OPEN, [{ at: MAY15, approvedBy: 'Sam Lee', state: { amountUsd: 1000, from: OPEN.from, to: MAY15 } }]) }
    const next: PoolAllocationHistory = { id: 'base-2', kind: 'baseline', initial: { amountUsd: 1500, from: MAY15, to: null }, addedAt: MAY15, addedBy: { viaRequest: false, askedBy: null, approvedBy: 'Sam Lee' }, updates: [] }
    const o = build([old, next], resolveRangeFrame('2026-04-01', '2026-06-30'), '2026-07-05', 4000)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1000 },
      { x: 30, usd: 2500 },
      { x: 61, usd: 4000 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind, c.amount_usd, c.budget_after_usd, c.approved_by])).toEqual([['2026-05-15', 30, 'edit', '500.00', '1500.00', 'Sam Lee']])
  })
})

describe('buildOutlook: markers over several months follow the monthly rule', () => {
  it("states each marker's budget as its month's budget, not the level of the day it happened", () => {
    const july = topUp('a', 500, '2026-07-01T00:00:00.000Z', { from: '2026-07-01T00:00:00.000Z', to: '2026-07-20T00:00:00.000Z' })
    const late = topUp('b', 300, '2026-07-25T09:00:00.000Z', { from: '2026-07-25T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' })
    const o = build([baseline(1000), july, late], resolveRangeFrame('2026-07-01', '2026-08-31'), '2026-09-05', 3100)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1800 },
      { x: 31, usd: 3100 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-07-20', 31, 'ended', '-500.00', '1300.00'],
      ['2026-07-25', 0, 'top-up', '300.00', '1800.00'],
    ])
  })

  it('marks a period ending at noon on the 1st the month after, since its own month counts it whole', () => {
    const top = topUp('t', 500, '2026-10-01T00:00:00.000Z', { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T12:00:00.000Z' })
    const o = build([baseline(1000), top], resolveRangeFrame('2026-10-01', '2026-12-31'), '2027-01-05', 4000)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1500 },
      { x: 31, usd: 3000 },
      { x: 61, usd: 4000 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.kind, c.budget_after_usd])).toEqual([['2026-11-01', 61, 'ended', '1000.00']])
    const toNov = build([baseline(1000), top], resolveRangeFrame('2026-10-01', '2026-11-30'), '2026-12-05', 3000)
    expect(toNov.chart.budget_changes ?? []).toEqual([])
  })

  it('marks a period that ended before a mid-month frame start where the line drops for it, and nothing else from before the frame', () => {
    const early = topUp('t', 500, '2026-01-02T00:00:00.000Z', { from: '2026-01-02T00:00:00.000Z', to: '2026-01-10T00:00:00.000Z' })
    const o = build([baseline(1000), early], resolveRangeFrame('2026-01-16', '2026-02-28'), '2026-03-05', 2500)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1500 },
      { x: 16, usd: 2500 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.month, c.kind, c.budget_after_usd])).toEqual([['2026-01-10', 16, '2026-02', 'ended', '1000.00']])
  })

  it('marks an edit in the first month whose budget it changes: shortening a top-up to end earlier in its own month takes effect the month after', () => {
    const shortened = topUp('t', 500, '2026-06-01T00:00:00.000Z', { from: '2026-06-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }, REQUEST, [
      { at: '2026-07-20T09:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: '2026-06-01T00:00:00.000Z', to: '2026-07-15T00:00:00.000Z' } },
    ])
    const o = build([baseline(1000), shortened], resolveRangeFrame('2026-06-01', '2026-08-31'), '2026-09-05', 4000)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 1500 },
      { x: 30, usd: 3000 },
      { x: 61, usd: 4000 },
    ])
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.month, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([['2026-07-20', 61, '2026-08', 'edit', '-500.00', '1000.00']])
  })

  it('marks one step a month: an end extended within its month is one end, and one undone by an extension is none', () => {
    const range = (to: string) => ({ amountUsd: 500, from: '2026-06-01T00:00:00.000Z', to })
    const extended = (to: string) =>
      topUp('t', 500, '2026-06-01T00:00:00.000Z', { from: '2026-06-01T00:00:00.000Z', to: '2026-07-15T00:00:00.000Z' }, REQUEST, [
        { at: '2026-07-20T09:00:00.000Z', approvedBy: 'Sam Lee', state: range(to) },
      ])
    const within = build([baseline(1000), extended('2026-07-25T00:00:00.000Z')], resolveRangeFrame('2026-06-01', '2026-08-31'), '2026-09-05', 4000)
    expect(within.chart.budget_running).toEqual([
      { x: 0, usd: 1500 },
      { x: 30, usd: 3000 },
      { x: 61, usd: 4000 },
    ])
    expect(within.chart.budget_changes?.map((c) => [c.day, c.x, c.month, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([['2026-07-25', 61, '2026-08', 'ended', '-500.00', '1000.00']])
    const past = build([baseline(1000), extended('2026-09-10T00:00:00.000Z')], resolveRangeFrame('2026-06-01', '2026-08-31'), '2026-09-05', 4500)
    expect(past.chart.budget_running?.at(-1)).toEqual({ x: 61, usd: 4500 })
    expect(past.chart.budget_changes ?? []).toEqual([])
  })

  it('marks two changes that take effect in one later month as one step, naming who asked and approved', () => {
    const ends = topUp('a', 500, '2026-06-01T00:00:00.000Z', { from: '2026-06-01T00:00:00.000Z', to: '2026-07-10T00:00:00.000Z' })
    const adds = topUp('b', 300, '2026-08-05T09:00:00.000Z', { from: '2026-08-05T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' }, { viaRequest: true, askedBy: 'Ana Ruiz', approvedBy: 'Sam Lee' })
    const o = build([baseline(1000), ends, adds], resolveRangeFrame('2026-06-01', '2026-08-31'), '2026-09-05', 4300)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.month, c.kind, c.amount_usd, c.budget_after_usd, c.asked_by, c.approved_by])).toEqual([['2026-08-05', '2026-08', 'edit', '-200.00', '1300.00', 'Ana Ruiz', 'Sam Lee']])
  })

  it('marks an amount edit in the month it was made, the first month it changes', () => {
    const edited = baseline(1000, OPEN, [{ at: '2026-07-10T09:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 1200, ...OPEN } }])
    const o = build([edited], resolveRangeFrame('2026-07-01', '2026-08-31'), '2026-09-05', 2400)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.x, c.month, c.kind, c.budget_after_usd])).toEqual([['2026-07-10', 0, '2026-07', 'edit', '1200.00']])
  })

  it("counts each allocation's current state even when its last edit is after the frame", () => {
    const jan = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' }
    const feb = { from: '2026-02-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' }
    const a: PoolAllocationHistory = { id: 'a', kind: 'baseline', initial: { amountUsd: 100, ...jan }, addedAt: null, addedBy: null, current: { amountUsd: 200, ...jan }, updates: [] }
    const b: PoolAllocationHistory = { id: 'b', kind: 'baseline', initial: { amountUsd: 200, ...feb }, addedAt: null, addedBy: null, current: { amountUsd: 100, ...feb }, updates: [] }
    expect([monthBudgetUsd([a, b], '2026-01'), monthBudgetUsd([a, b], '2026-02')]).toEqual([200, 100])
    const o = build([a, b], resolveRangeFrame('2026-01-01', '2026-02-28'), '2026-03-05', 300)
    expect(o.chart.budget_running).toEqual([
      { x: 0, usd: 200 },
      { x: 31, usd: 300 },
    ])
  })
})

describe('buildOutlook: the replay needs no state matching and no frame budget', () => {
  const aug = () => resolveOutlookFrame(FACTS, '2026-08-11')

  it('keeps two identical top-ups apart when the first is edited, each with its own asker', () => {
    const edit = [{ at: '2026-08-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-20T00:00:00.000Z' } }]
    const second = { viaRequest: true, askedBy: 'Alex Kim', approvedBy: 'Sam Lee' }
    const r = budgetStepsOf([baseline(1000), topUp('a', 500, '2026-08-06T09:00:00.000Z', OPEN, REQUEST, edit), topUp('b', 500, '2026-08-07T09:00:00.000Z', OPEN, second)], aug())
    expect(r.changes.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-07', 'top-up', '500.00', '2000.00'],
      ['2026-08-20', 'ended', '-500.00', '1500.00'],
    ])
    expect(r.changes.map((c) => c.asked_by)).toEqual(['Priya Nair', 'Alex Kim', null])
  })

  it('counts a top-up with no recorded creation over its range and names nobody as having asked', () => {
    const legacy: PoolAllocationHistory = { id: 'old', kind: 'top-up', initial: { amountUsd: 500, from: '2026-07-01T00:00:00.000Z', to: '2026-08-05T00:00:00.000Z' }, addedAt: null, addedBy: null, updates: [] }
    const o = build([baseline(1000), legacy], aug(), '2026-08-11', 1000)
    expect(o.chart.budget_start_usd).toBe(1500)
    expect(steps(o)).toEqual([['2026-08-05', 'ended', '-500.00', '1000.00']])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: null, approved_by: null })
  })

  it('replays the level a month had before a later raise, and draws the month flat at the budget it now counts', () => {
    const history = [baseline(1000, OPEN, [{ at: '2026-09-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 1400, ...OPEN } }])]
    expect(budgetStepsOf(history, closedMonthFrame('2026-08'))).toEqual({ startUsd: 1000, changes: [] })
    const o = build(history, closedMonthFrame('2026-08'), '2026-12-20', 1400)
    expect(o.chart.budget_usd).toBe(1400)
    expect(o.chart).not.toHaveProperty('budget_start_usd')
    expect(o.chart).not.toHaveProperty('budget_changes')
    expect(o.chart.aria_label).toContain('against a $1,400 budget')
  })

  it('steps for a baseline created mid-month with a range that starts earlier', () => {
    const made: PoolAllocationHistory = { ...baseline(1000), addedAt: '2026-08-10T08:00:00.000Z', addedBy: { viaRequest: false, askedBy: null, approvedBy: 'Sam Lee' } }
    const o = build([made], aug(), '2026-08-11', 1000)
    expect(o.chart.budget_start_usd).toBe(0)
    expect(steps(o)).toEqual([['2026-08-10', 'edit', '1000.00', '1000.00']])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ via: 'direct', asked_by: null, approved_by: 'Sam Lee' })
  })
})

describe('buildBudgetHistory: from the row, its creation link and its own updates', () => {
  const row = (id: string, createdEventId: string | null) => ({ id, kind: 'top-up' as const, amountUsd: 500, from: OPEN.from, to: OPEN.to, createdAt: '2026-08-06T09:00:00.000Z', createdEventId })
  const creators = new Map([['e1', REQUEST]])

  it('counts from created_at and takes the asker from the creating event', () => {
    const [h] = buildBudgetHistory([row('t', 'e1')], [], creators)
    expect(h).toMatchObject({ addedAt: '2026-08-06T09:00:00.000Z', addedBy: REQUEST, initial: { amountUsd: 500 } })
  })

  it('starts an edited row from its first update before-state and keeps its updates in time order', () => {
    const state = { amountUsd: 500, ...OPEN }
    const later = { allocationId: 't', at: '2026-08-20T00:00:00.000Z', approvedBy: null, before: { ...state, amountUsd: 400 }, after: { ...state, amountUsd: 450 } }
    const first = { allocationId: 't', at: '2026-08-10T00:00:00.000Z', approvedBy: 'Sam Lee', before: state, after: { ...state, amountUsd: 400 } }
    const other = { allocationId: 'x', at: '2026-08-09T00:00:00.000Z', approvedBy: null, before: { ...state, amountUsd: 1 }, after: state }
    const [h] = buildBudgetHistory([row('t', 'e1')], [later, first, other], creators)
    expect(h!.initial.amountUsd).toBe(500)
    expect(h!.updates.map((u) => u.state.amountUsd)).toEqual([400, 450])
  })

  it('treats a row whose link is NULL as unknown: over its range, no asker', () => {
    const [h] = buildBudgetHistory([row('t', null)], [], creators)
    expect(h).toMatchObject({ addedAt: null, addedBy: null })
  })
})
