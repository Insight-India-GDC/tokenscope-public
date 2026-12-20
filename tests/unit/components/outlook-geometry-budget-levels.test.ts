import { describe, it, expect } from 'vitest'
import { buildOutlookGeometry } from '../../../app/components/projects/outlook-geometry'
import type { OutlookChart } from '../../../shared/schemas/project-outlook'

const layout = { width: 600, height: 300, left: 40, right: 20, top: 20, bottom: 30 }
const change = (day: string, x: number, after: string, amount: string) => ({
  day, x, label: day, kind: 'top-up' as const, amount_usd: amount, budget_after_usd: after, via: 'direct' as const, asked_by: null, approved_by: 'Sam Lee',
})

describe('buildOutlookGeometry: the axis holds every budget level', () => {
  it('keeps a level that was raised and lowered again inside the plot', () => {
    const chart = {
      frame_kind: 'month',
      days_total: 30,
      actual: [{ x: 0, usd: 50, partial: false }],
      pace_end_usd: 1000,
      forecast: null,
      budget_usd: 1000,
      budget_start_usd: 1000,
      budget_changes: [change('2026-08-06', 5, '5000.00', '4000.00'), change('2026-08-09', 8, '1000.00', '-4000.00')],
      labels: { start: 'Aug 1', today: 'today', end: 'month end' },
      aria_label: '',
      table: [],
    } as unknown as OutlookChart
    const g = buildOutlookGeometry(chart, layout)
    expect(g.yMax).toBeGreaterThanOrEqual(5000)
    expect(g.budgetMarks[0]!.change.budget_after_usd).toBe('5000.00')
    for (const m of g.budgetMarks) {
      expect(m.y).toBeGreaterThanOrEqual(layout.top)
      expect(m.y).toBeLessThanOrEqual(layout.height - layout.bottom)
    }
    expect(g.budgetMarks[0]!.y).toBeLessThan(g.budgetMarks[1]!.y)
  })

  it('draws the replayed path with no steps and no current budget', () => {
    const chart = {
      frame_kind: 'month', days_total: 30, actual: [{ x: 0, usd: 50, partial: false }], pace_end_usd: null, forecast: null,
      budget_usd: null, budget_start_usd: 1000, labels: { start: 'Aug 1', today: 'today', end: 'month end' }, aria_label: '', table: [],
    } as unknown as OutlookChart
    const g = buildOutlookGeometry(chart, layout)
    expect(g.budgetPath).not.toBe('')
    expect(g.budgetEnd?.usd).toBe(1000)
    expect(g.budgetMarks).toEqual([])
  })
})

describe('buildOutlookGeometry: the running budget line over several months', () => {
  const running = {
    frame_kind: 'project', days_total: 92, actual: [{ x: 0, usd: 50, partial: false }], pace_end_usd: 4500, forecast: null,
    budget_usd: 4500,
    budget_running: [{ x: 0, usd: 1500 }, { x: 31, usd: 3000 }, { x: 61, usd: 4500 }],
    budget_changes: [change('2026-10-10', 0, '1500.00', '500.00'), change('2026-11-12', 31, '1500.00', '0.00')],
    labels: { start: 'Oct 1, 2026', today: 'Dec 31, 2026', end: 'end, Dec 31, 2026' }, aria_label: '', table: [],
  } as unknown as OutlookChart

  it('steps up at each month start to the frame budget and ends there', () => {
    const g = buildOutlookGeometry(running, layout)
    const x = (d: number) => (40 + (d / 92) * 540).toFixed(1)
    const y = (v: number) => (20 + 250 - (v / g.yMax) * 250).toFixed(1)
    expect(g.budgetPath).toBe(`M${x(0)},${y(1500)} L${x(31)},${y(1500)} L${x(31)},${y(3000)} L${x(61)},${y(3000)} L${x(61)},${y(4500)} L${x(92)},${y(4500)}`)
    expect(g.budgetEnd?.usd).toBe(4500)
    expect(g.yMax).toBeGreaterThanOrEqual(4500)
  })

  it('sits each change on the running line after the step at its x, not at its amount a month', () => {
    const g = buildOutlookGeometry(running, layout)
    const yOf = (v: number) => 20 + 250 - (v / g.yMax) * 250
    expect(g.budgetMarks.map((m) => m.y)).toEqual([yOf(1500), yOf(3000)])
  })
})
