// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  CAMPAIGN_BASELINE_DAYS,
  CHECKPOINT_WINDOW_DAYS,
  LEVER_FINDING,
  LEVER_MEASURES,
  campaignWindows,
  type CampaignWindows,
} from '../../../shared/finops/campaigns'
import { DOLLAR_LEVERS, FINDING_DOLLAR_LEVER } from '../../../shared/finops/levers'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'

const days = (from: string, to: string): number =>
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1

const atInstant = (iso: string): CampaignWindows =>
  campaignWindows('2026-11-10', resolveServerClock(new Date(iso)).settledThrough)

describe('campaignWindows: the calendar of a campaign started on 2026-11-10', () => {
  const w = campaignWindows('2026-11-10', '2026-12-17')

  it('has a 56-day baseline that ends the day before the start', () => {
    expect(w.baseline).toEqual({ from: '2026-09-15', to: '2026-11-09' })
    expect(days(w.baseline.from, w.baseline.to)).toBe(CAMPAIGN_BASELINE_DAYS)
  })

  it('puts day 30, 60 and 90 at start + N, each closing a 14-day window that ends on it', () => {
    expect(w.checkpoints.map((c) => [c.day, c.date, c.window.from, c.window.to, c.early])).toEqual([
      [30, '2026-12-10', '2026-11-27', '2026-12-10', true],
      [60, '2027-01-09', '2026-12-27', '2027-01-09', false],
      [90, '2027-02-08', '2027-01-26', '2027-02-08', false],
    ])
    for (const c of w.checkpoints)
      expect(days(c.window.from, c.window.to)).toBe(CHECKPOINT_WINDOW_DAYS)
  })

  it('draws the chart from the first baseline day to day 90 and stops it at the last settled day', () => {
    expect(w.chart).toEqual({ from: '2026-09-15', to: '2027-02-08' })
    expect(w.shownThrough).toBe('2026-12-17')
    expect(w.dayIndex).toBe(37)
    expect(w.baselineComplete).toBe(true)
  })
})

describe('campaignWindows at the UTC day boundary: day 30 is reached only once 2026-12-10 is settled', () => {
  it('is ahead at 2026-12-10T23:59:59Z, when the last settled day is 12-09', () => {
    const w = atInstant('2026-12-10T23:59:59Z')
    expect(w.checkpoints[0]).toMatchObject({ day: 30, reached: false })
    expect(w.dayIndex).toBe(29)
    expect(w.shownThrough).toBe('2026-12-09')
  })

  it('is reached at 2026-12-11T00:00:01Z, when 12-10 has settled', () => {
    const w = atInstant('2026-12-11T00:00:01Z')
    expect(w.checkpoints[0]).toMatchObject({ day: 30, reached: true })
    expect(w.checkpoints[1]!.reached).toBe(false)
    expect(w.dayIndex).toBe(30)
  })

  it('is still ahead at 09:59 on 11 Dec in Sydney (22:59Z on 10 Dec): the local date never moves the day', () => {
    const w = atInstant('2026-12-11T09:59:00+11:00')
    expect(w.checkpoints[0]!.reached).toBe(false)
    expect(w.shownThrough).toBe('2026-12-09')
  })
})

describe('campaignWindows across month and year ends', () => {
  it('crosses into the next year for a start on 2026-12-20', () => {
    const w = campaignWindows('2026-12-20', '2026-12-25')
    expect(w.baseline).toEqual({ from: '2026-10-25', to: '2026-12-19' })
    expect(w.checkpoints.map((c) => c.date)).toEqual(['2027-01-19', '2027-02-18', '2027-03-20'])
    expect(w.checkpoints[2]!.window).toEqual({ from: '2027-03-07', to: '2027-03-20' })
  })

  it('counts 29 February in a leap year for a start on 2028-01-31', () => {
    const w = campaignWindows('2028-01-31', '2028-01-31')
    expect(w.checkpoints[0]!.date).toBe('2028-03-01')
    expect(w.checkpoints[0]!.window).toEqual({ from: '2028-02-17', to: '2028-03-01' })
    expect(w.baseline).toEqual({ from: '2027-12-06', to: '2028-01-30' })
  })

  it('has no day index and an incomplete baseline for a start in the future', () => {
    const w = campaignWindows('2027-01-05', '2026-12-17')
    expect(w.dayIndex).toBeNull()
    expect(w.baselineComplete).toBe(false)
    expect(w.baseline).toEqual({ from: '2026-11-10', to: '2027-01-04' })
    expect(w.shownThrough).toBe('2026-12-17')
    expect(w.checkpoints.every((c) => !c.reached)).toBe(true)
  })
})

type StartRelation = 'past' | 'today' | 'future'
type SettledPosition = 'before-baseline' | 'inside-baseline' | 'after-start' | 'after-day-90'

function startRelation(start: string, settledThrough: string): StartRelation {
  const today = shiftUtcDay(settledThrough, 1)
  return start < today ? 'past' : start === today ? 'today' : 'future'
}

function settledPosition(start: string, settledThrough: string): SettledPosition {
  if (settledThrough < shiftUtcDay(start, -CAMPAIGN_BASELINE_DAYS)) return 'before-baseline'
  if (settledThrough < start) return 'inside-baseline'
  if (settledThrough < shiftUtcDay(start, 90)) return 'after-start'
  return 'after-day-90'
}

const STATE_TABLE: Array<{
  start: StartRelation
  settled: SettledPosition
  dayIndex: 'null' | 'days since start'
  baselineComplete: boolean
  shownThrough: 'null' | 'settledThrough' | 'day 90'
}> = [
  {
    start: 'past',
    settled: 'after-start',
    dayIndex: 'days since start',
    baselineComplete: true,
    shownThrough: 'settledThrough',
  },
  {
    start: 'past',
    settled: 'after-day-90',
    dayIndex: 'days since start',
    baselineComplete: true,
    shownThrough: 'day 90',
  },
  {
    start: 'today',
    settled: 'inside-baseline',
    dayIndex: 'null',
    baselineComplete: true,
    shownThrough: 'settledThrough',
  },
  {
    start: 'future',
    settled: 'inside-baseline',
    dayIndex: 'null',
    baselineComplete: false,
    shownThrough: 'settledThrough',
  },
  {
    start: 'future',
    settled: 'before-baseline',
    dayIndex: 'null',
    baselineComplete: false,
    shownThrough: 'null',
  },
]

describe('campaignWindows state table: {start past/today/future} x {settledThrough before baseline / inside baseline / after start / after day 90}', () => {
  const start = '2026-11-10'
  const sweep = Array.from({ length: 170 }, (_, i) => shiftUtcDay(start, i - 70))

  it('reaches exactly the five possible cells; a past start never has its settled day before the start, a start today always has the last baseline day settled, a future start never has a settled day after it', () => {
    const seen = new Set(
      sweep.map((s) => `${startRelation(start, s)} x ${settledPosition(start, s)}`),
    )
    expect([...seen].sort()).toEqual(STATE_TABLE.map((r) => `${r.start} x ${r.settled}`).sort())
  })

  it('never shows, indexes or reaches a day after settledThrough, and reaches a checkpoint exactly when its whole 14-day window is settled', () => {
    for (const settledThrough of sweep) {
      const w = campaignWindows(start, settledThrough)
      const row = STATE_TABLE.find(
        (r) =>
          r.start === startRelation(start, settledThrough) &&
          r.settled === settledPosition(start, settledThrough),
      )!
      const label = `${row.start} x ${row.settled} at ${settledThrough}`
      expect(w.dayIndex, label).toBe(
        row.dayIndex === 'null' ? null : days(start, settledThrough) - 1,
      )
      expect(w.baselineComplete, label).toBe(row.baselineComplete)
      expect(w.shownThrough, label).toBe(
        row.shownThrough === 'null'
          ? null
          : row.shownThrough === 'day 90'
            ? w.chart.to
            : settledThrough,
      )
      if (w.shownThrough !== null) {
        expect(w.shownThrough <= settledThrough, label).toBe(true)
        expect(w.shownThrough >= w.chart.from && w.shownThrough <= w.chart.to, label).toBe(true)
      }
      if (w.dayIndex !== null) expect(shiftUtcDay(start, w.dayIndex), label).toBe(settledThrough)
      for (const c of w.checkpoints) {
        expect(c.reached, `${label} day ${c.day}`).toBe(
          c.window.from <= settledThrough && c.window.to <= settledThrough,
        )
        expect(
          c.window.from > w.baseline.to,
          `${label} day ${c.day} window after the baseline`,
        ).toBe(true)
      }
    }
  })
})

describe('the lever tables', () => {
  it('LEVER_FINDING is the exact inverse of FINDING_DOLLAR_LEVER, one finding per dollar lever', () => {
    const inverted = Object.fromEntries(
      Object.entries(FINDING_DOLLAR_LEVER).map(([finding, lever]) => [lever, finding]),
    )
    expect(LEVER_FINDING).toEqual(inverted)
    expect(Object.keys(LEVER_FINDING).sort()).toEqual([...DOLLAR_LEVERS].sort())
    expect(Object.keys(FINDING_DOLLAR_LEVER)).toHaveLength(DOLLAR_LEVERS.length)
  })

  it('gives every dollar lever at least one measure', () => {
    for (const lever of DOLLAR_LEVERS)
      expect(LEVER_MEASURES[lever].length, lever).toBeGreaterThan(0)
  })
})
