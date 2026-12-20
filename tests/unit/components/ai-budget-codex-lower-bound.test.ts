// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import BudgetByTool from '../../../app/components/ai-budget/BudgetByTool.vue'
import BudgetOverview from '../../../app/components/ai-budget/BudgetOverview.vue'

const stubs = { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' }, BudgetChart: true } } }
const NOTE = 'No OpenAI bill is connected.'

const codexPanel = (yearUsd: number | null, monthUsd: number | null, unpricedMonths: string[]) => ({
  tool: 'openai', label: 'OpenAI Codex', shape: 'indicative-usage', indicative: true,
  codex: { indicative_usd: yearUsd, unpriced_months: unpricedMonths, note: NOTE },
  budget_year_usd: null, spent_year_usd: yearUsd ?? 0, no_bill: false, forecast_year_usd: null, status: 'no-budget', over_by_usd: null,
  forecast: { tool: 'openai', label: 'OpenAI Codex', estimated: true, status: 'none', reason: 'indicative-only', settled_day_count: 0, settled_through: null, daily_mean_usd: null, months: [], year_usd: null, basis_current: '', basis_later: '', incomplete: [] },
  month: { month: '2026-12', budget_usd: null, spent_usd: monthUsd, days_left: 14 },
  chart: [
    { month: '2026-11', spent_usd: 1.5, budget_usd: null },
    { month: '2026-12', spent_usd: monthUsd, budget_usd: null },
  ],
})
const tools = (panel: ReturnType<typeof codexPanel>) => ({
  view: 'by-tool', year: 2026, clock: { now: '2026-12-18T10:00:00Z', today: '2026-12-18', settled_through: '2026-12-15' }, selected_tool: null,
  panels: [panel],
  footer: { company_budget_usd: null, tool_budgets_usd: 0, tools: [], difference_usd: null, direction: 'not-comparable', spent_usd: 0, forecast_usd: null, over_by_usd: null, left_out: [] },
})
const byTool = (panel: ReturnType<typeof codexPanel>) => mount(BudgetByTool, { props: { data: tools(panel) as never }, ...stubs })
const tableRow = (w: ReturnType<typeof byTool>, name: string) =>
  w.findAll('[data-testid="ai-budget-panel-openai"] tbody tr').find((r) => r.text().startsWith(name))!.find('td').text()

describe('AI budget, By tool: the Codex card never reads a lower bound as a firm figure', () => {
  it('a month with unpriced Codex usage reads "at least" the priced part, in cents, never $0', () => {
    const w = byTool(codexPanel(1.58, 0.08, ['2026-12']))
    expect(w.get('[data-testid="ai-budget-panel-spent-openai"]').text()).toBe('at least $1.58')
    expect(w.get('[data-testid="ai-budget-panel-month-openai"]').text()).toBe('at least $0.08')
    expect(w.get('[data-testid="ai-budget-panel-openai"] [role="progressbar"]').attributes('aria-valuetext')).toBe('at least $0.08')
    expect(tableRow(w, 'Dec 2026')).toBe('at least $0.08')
    expect(tableRow(w, 'Nov 2026')).toBe('$1.50')
  })

  it('nothing priced reads Unknown, on the card, the month and the table', () => {
    const w = byTool(codexPanel(null, null, ['2026-12']))
    expect(w.get('[data-testid="ai-budget-panel-spent-openai"]').text()).toBe('Unknown')
    expect(w.get('[data-testid="ai-budget-panel-month-openai"]').text()).toBe('Unknown')
    expect(tableRow(w, 'Dec 2026')).toBe('Unknown')
  })

  it('fully priced Codex usage shows its cents, not a figure rounded to $0', () => {
    const w = byTool(codexPanel(0.4, 0.08, []))
    expect(w.get('[data-testid="ai-budget-panel-spent-openai"]').text()).toBe('$0.40')
    expect(w.get('[data-testid="ai-budget-panel-month-openai"]').text()).toBe('$0.08')
  })
})

const summary = (codex: { indicative_usd: number | null; unpriced_months: string[] }, decUsd: number | null) => ({
  view: 'overview', year: 2026, clock: { now: '2026-12-18T10:00:00Z', today: '2026-12-18', settled_through: '2026-12-15' }, lens: 'billed',
  consumption_note: 'n', settle_rule: 'r', budget: { set: true, year_usd: 4800, months_usd: [] },
  spent: { billed_usd: 300, microsoft_estimated_usd: null, codex_indicative_usd: codex.indicative_usd, total_usd: 300, includes_estimate: false, by_tool: [] },
  month: { month: '2026-12', budget_usd: 400, spent_usd: 30, forecast_usd: 390, days_left: 14 },
  months: [{ month: '2026-12', state: 'current', budget_usd: 400, anthropic_usd: 30, github_usd: null, microsoft_usd: null, openai_usd: decUsd, spent_usd: 30, forecast_usd: 390 }],
  chart: { days: [], forecast: [], notes: [] },
  forecast: { year_usd: 4000, months: [], included: ['anthropic'], excluded: [], incomplete: [] },
  tools: [{ tool: 'openai', label: 'OpenAI Codex', estimated: true, indicative: true, budget_year_usd: null, spent_usd: codex.indicative_usd ?? 0, no_bill: false, forecast_year_usd: null, status: 'no-budget', over_by_usd: null, settled_through: null }],
  codex: { ...codex, note: NOTE },
  company_status: { status: 'on-track', over_by_usd: null }, drivers: [], drivers_unchecked: false, unsettled_days: [], incomplete: [],
  kind_of_work: { month: '2026-12', lens: 'usage', note: 'n', total_usd: 0, rows: [] }, selected_tool: null,
})
const overview = (s: ReturnType<typeof summary>) => mount(BudgetOverview, { props: { data: s as never, canSetBudgets: false }, ...stubs })

describe('AI budget, Overview: the Codex card and lines say "at least" where usage is unpriced', () => {
  it('a month with unpriced Codex usage reads "at least" the priced part on the card, the line and the month table', () => {
    const w = overview(summary({ indicative_usd: 0.08, unpriced_months: ['2026-12'] }, 0.08))
    expect(w.get('[data-testid="ai-budget-tool-spent-openai"]').text()).toBe('at least $0.08')
    expect(w.get('[data-testid="ai-budget-codex-indicative"]').text()).toContain('OpenAI Codex at least $0.08')
    expect(w.get('[data-testid="ai-budget-codex-month-2026-12"]').text()).toBe('at least $0.08')
  })

  it('nothing priced reads Unknown on the card', () => {
    const w = overview(summary({ indicative_usd: null, unpriced_months: ['2026-12'] }, null))
    expect(w.get('[data-testid="ai-budget-tool-spent-openai"]').text()).toBe('Unknown')
    expect(w.get('[data-testid="ai-budget-codex-month-2026-12"]').text()).toBe('Unknown')
  })

  it('fully priced Codex usage shows its cents on the card', () => {
    const w = overview(summary({ indicative_usd: 0.4, unpriced_months: [] }, 0.4))
    expect(w.get('[data-testid="ai-budget-tool-spent-openai"]').text()).toBe('$0.40')
  })
})
