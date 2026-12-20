// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import OutlookChart from '../../../app/components/projects/OutlookChart.vue'
import type { OutlookChart as OutlookChartData } from '../../../shared/schemas/project-outlook'

const ended = (day: string, x: number) => ({
  day, x, label: 'Dec 31', kind: 'ended' as const, amount_usd: '-1000.00', budget_after_usd: '0.00', via: 'direct' as const, asked_by: null, approved_by: null,
})

const chart = (changes: ReturnType<typeof ended>[]) =>
  ({
    frame_kind: 'month',
    days_total: 31,
    actual: [{ x: 0, usd: 50, partial: false }, { x: 8, usd: 519, partial: false }],
    pace_end_usd: 1000,
    forecast: null,
    budget_usd: 1000,
    budget_start_usd: 1000,
    budget_changes: changes,
    labels: { start: 'Dec 1', today: 'today', end: 'month end, Dec 31' },
    aria_label: 'Budget path',
    table: [],
  }) as unknown as OutlookChartData

const labelSpan = (w: ReturnType<typeof mount>) => {
  const t = w.get('[data-testid="outlook-budget-label"]')
  const right = Number(t.attributes('x'))
  return { right, left: right - t.text().length * 6.6 * 1.1, y: Number(t.attributes('y')) }
}

const at = (x: number, after: string) => ({ ...ended(`2026-12-${String(x + 1).padStart(2, '0')}`, x), budget_after_usd: after })

const overlaps = (w: ReturnType<typeof mount>) => {
  const label = labelSpan(w)
  expect(label.left).toBeGreaterThanOrEqual(52)
  expect(label.y - 12).toBeGreaterThanOrEqual(18)
  expect(label.y + 3).toBeLessThanOrEqual(280 - 34)
  return w
    .findAll('[data-testid^="outlook-budget-mark-"] circle')
    .map((c) => ({ x: Number(c.attributes('cx')), y: Number(c.attributes('cy')) }))
    .filter((m) => m.x + 8.5 >= label.left && m.x - 8.5 <= label.right && m.y + 8.5 >= label.y - 12 && m.y - 8.5 <= label.y + 3)
}

const markLabelClashes = (w: ReturnType<typeof mount>) => {
  const label = labelSpan(w)
  return w
    .findAll('[data-testid^="outlook-budget-mark-"] text')
    .map((t) => {
      const x = Number(t.attributes('x'))
      const width = t.text().length * 6.6
      const left = t.attributes('text-anchor') === 'end' ? x - width : x
      return { text: t.text(), left, right: left + width, y: Number(t.attributes('y')) }
    })
    .filter((m) => m.right > label.left && m.left < label.right && m.y + 3 > label.y - 12 && m.y - 12 < label.y + 3)
}

describe('OutlookChart: the budget label and the change marks', () => {
  it('ends the label left of the whole marker (r 6, stroke 2.5) where the path ends at $0', () => {
    const w = mount(OutlookChart, { props: { chart: chart([ended('2026-12-31', 30)]), usedUsd: '519', budgetUsd: '1000' } })
    const label = labelSpan(w)
    expect(w.get('[data-testid="outlook-budget-label"]').text()).toBe('Budget $0')
    const c = w.get('[data-testid="outlook-budget-mark-0"] circle')
    const cx = Number(c.attributes('cx'))
    expect(cx - 6 - 1.25).toBeGreaterThan(label.right)
    expect(label.right).toBe(cx - 8.5 - 2)
    expect(label.y).toBe(280 - 34 - 6)
  })

  it('keeps the label inside the plot, raised above the marks, when $0 marks fill the whole bottom line', () => {
    const marks = Array.from({ length: 31 }, (_, x) => ended(`2026-12-${String(x + 1).padStart(2, '0')}`, x))
    const w = mount(OutlookChart, { props: { chart: chart(marks), usedUsd: '519', budgetUsd: '1000' } })
    const label = labelSpan(w)
    expect(label.left).toBeGreaterThanOrEqual(52)
    const tops = w.findAll('[data-testid^="outlook-budget-mark-"] circle').map((c) => Number(c.attributes('cy')) - 6 - 1.25)
    expect(label.y).toBeLessThan(Math.min(...tops))
  })

  it('keeps a mark label off the date axis when a change just before the end sits near $0', () => {
    const near = { ...ended('2026-12-28', 27), label: 'Dec 28', kind: 'top-up' as const, amount_usd: '-990.00', budget_after_usd: '10.00' }
    const w = mount(OutlookChart, { props: { chart: chart([near, ended('2026-12-31', 30)]), usedUsd: '519', budgetUsd: '1000' } })
    const ys = w.findAll('[data-testid^="outlook-budget-mark-"] text').map((t) => Number(t.attributes('y')))
    expect(ys.length).toBeGreaterThan(0)
    for (const y of ys) expect(y).toBeLessThanOrEqual(280 - 34 - 2)
    expect(markLabelClashes(w)).toEqual([])
  })

  it('puts the label below the line when dense marks at the top budget leave no room above', () => {
    const marks = Array.from({ length: 31 }, (_, x) => ({ ...at(x, '1000.00'), kind: 'top-up' as const }))
    const w = mount(OutlookChart, { props: { chart: chart(marks), usedUsd: '519', budgetUsd: '1000' } })
    expect(overlaps(w)).toEqual([])
    const label = labelSpan(w)
    const markY = Number(w.get('[data-testid="outlook-budget-mark-30"] circle').attributes('cy'))
    expect(label.right).toBe(560 - 16 - 2)
    expect(label.y - 12).toBeGreaterThan(markY + 8.5)
    expect(label.y - 12).toBeLessThanOrEqual(markY + 8.5 + 4)
  })

  it('keeps the label off marks at other budget levels when $0 marks fill the bottom line', () => {
    const levels = ['0.00', '0.00', '100.00', '0.00', '200.00', '0.00', '0.00', '50.00']
    const marks = Array.from({ length: 31 }, (_, x) => at(x, levels[x % levels.length]!))
    const w = mount(OutlookChart, { props: { chart: chart(marks), usedUsd: '519', budgetUsd: '1000' } })
    expect(overlaps(w)).toEqual([])
    expect(markLabelClashes(w)).toEqual([])
  })

  it('leaves the label at the right edge when no mark is beside it', () => {
    const w = mount(OutlookChart, { props: { chart: chart([]), usedUsd: '519', budgetUsd: '1000' } })
    expect(labelSpan(w).right).toBe(560 - 16 - 2)
  })
})
