// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import BudgetByTool from '../../../app/components/ai-budget/BudgetByTool.vue'
import BudgetOverview from '../../../app/components/ai-budget/BudgetOverview.vue'
import TierExposureCard from '../../../app/components/reporting/TierExposureCard.vue'
import type { TierExposure, TierExposureArm } from '../../../shared/reports/tier-exposure'

const stubs = { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' }, BudgetChart: true } } }
const NOTE = 'No chargeable Copilot organisation is connected, so there is no billed Copilot amount.'
const CLOCK = { now: '2026-12-18T10:00:00Z', today: '2026-12-18', settled_through: '2026-12-15' }

const githubPanel = (note: string | null) => ({
  tool: 'github', label: 'GitHub Copilot', shape: 'seats-plus-credits', budget_year_usd: 1000, spent_year_usd: 0, no_bill: true,
  ...(note ? { not_chargeable_note: note } : {}), forecast_year_usd: null, status: 'incomplete', over_by_usd: null,
  forecast: { tool: 'github', label: 'GitHub Copilot', estimated: false, status: 'none', reason: 'no-bill', settled_day_count: 80, settled_through: '2026-12-15', daily_mean_usd: null, months: [], year_usd: null, basis_current: 'No bill received yet: no forecast.', basis_later: '', incomplete: [] },
  month: { month: '2026-12', budget_usd: null, spent_usd: null, days_left: 14 },
  chart: [{ month: '2026-12', spent_usd: null, budget_usd: null }],
  seats: { count: 0, price_usd: null }, seats_usd_year: 0, credits_usd_year: 0, unused: { count: 0 }, unused_list: null,
})
const toolsData = (note: string | null) => ({
  view: 'by-tool', year: 2026, clock: CLOCK, selected_tool: null, panels: [githubPanel(note)],
  footer: {
    company_budget_usd: null, tool_budgets_usd: 0, tools: [], difference_usd: null, direction: 'not-comparable', spent_usd: 0, forecast_usd: null, over_by_usd: null,
    left_out: note ? [] : ['GitHub Copilot'], ...(note ? { not_chargeable: [{ tool: 'github', label: 'GitHub Copilot', note }] } : {}),
  },
})
const byTool = (note: string | null) => mount(BudgetByTool, { props: { data: toolsData(note) as never }, ...stubs })

describe('AI budget, By tool: copy for a tool nothing can be billed for', () => {
  it('with every organisation NFR the panel, the cell and the footer say so, and none says a bill is awaited', () => {
    const w = byTool(NOTE)
    const text = w.text()
    expect(w.get('[data-testid="ai-budget-panel-no-forecast"]').text()).toBe(`No forecast. ${NOTE}`)
    expect(w.get('[data-testid="ai-budget-panel-no-bill"]').text()).toBe('Not billed')
    expect(w.get('[data-testid="ai-budget-by-tool-footer"]').text()).toContain(`leaves out GitHub Copilot: ${NOTE}`)
    expect(text).not.toContain('no bill received yet')
    expect(text).not.toContain('No bill yet')
  })
  it('with a chargeable organisation, or none connected, the copy is unchanged', () => {
    const w = byTool(null)
    expect(w.get('[data-testid="ai-budget-panel-no-forecast"]').text()).toBe('No forecast yet: no bill received for this year.')
    expect(w.get('[data-testid="ai-budget-panel-no-bill"]').text()).toBe('No bill yet')
    expect(w.get('[data-testid="ai-budget-by-tool-footer"]').text()).toContain('leaves out GitHub Copilot: no bill received yet')
  })
})

const summaryData = (note: string | null) => ({
  view: 'overview', year: 2026, clock: CLOCK, lens: 'billed', consumption_note: 'n', settle_rule: 'r', budget: { set: true, year_usd: 4800, months_usd: [] },
  spent: { billed_usd: 300, microsoft_estimated_usd: null, codex_indicative_usd: null, total_usd: 300, includes_estimate: false, by_tool: [] },
  month: { month: '2026-12', budget_usd: 400, spent_usd: 30, forecast_usd: 390, days_left: 14 },
  months: [{ month: '2026-12', state: 'current', budget_usd: 400, anthropic_usd: 30, github_usd: null, microsoft_usd: null, openai_usd: null, spent_usd: 30, forecast_usd: 390 }],
  chart: { days: [], forecast: [], notes: [] },
  forecast: { year_usd: 4000, months: [], included: ['anthropic'], excluded: [], incomplete: [] },
  tools: [{ tool: 'github', label: 'GitHub Copilot', estimated: false, budget_year_usd: 1000, spent_usd: 0, no_bill: true, ...(note ? { not_chargeable_note: note } : {}), forecast_year_usd: null, status: 'incomplete', over_by_usd: null, settled_through: null }],
  codex: null, company_status: { status: 'on-track', over_by_usd: null }, drivers: [], drivers_unchecked: false,
  unsettled_days: [{ tool: 'github', days: ['2026-12-10', '2026-12-11', '2026-12-12'] }], incomplete: [],
  kind_of_work: { month: '2026-12', lens: 'usage', note: 'n', total_usd: 0, rows: [] }, selected_tool: null,
})
const overview = (note: string | null) => mount(BudgetOverview, { props: { data: summaryData(note) as never, canSetBudgets: false }, ...stubs })

describe('AI budget, Overview: copy for a tool nothing can be billed for', () => {
  it('replaces "no bill received yet" and "N days not settled yet" with the capability copy', () => {
    const w = overview(NOTE)
    expect(w.get('[data-testid="ai-budget-not-chargeable-github"]').text()).toBe(`Leaves out GitHub Copilot: ${NOTE}`)
    expect(w.find('[data-testid="ai-budget-spent-left-out"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-unsettled"]').exists()).toBe(false)
    expect(w.get('[data-testid="ai-budget-no-bill-github"]').text()).toBe('Not billed')
    expect(w.text()).not.toContain('not settled yet')
  })
  it('with a chargeable organisation the copy is unchanged', () => {
    const w = overview(null)
    expect(w.get('[data-testid="ai-budget-spent-left-out"]').text()).toBe('Leaves out GitHub Copilot: no bill received yet.')
    expect(w.get('[data-testid="ai-budget-unsettled"]').text()).toContain('3 days not settled yet')
    expect(w.get('[data-testid="ai-budget-no-bill-github"]').text()).toBe('No bill yet')
  })
})

const DAY_GRAIN = "TokenScope has only the day's total for this money, from the usage report it reads for the day; GitHub billing was not read for it."
const arm = (over: Partial<TierExposureArm>): TierExposureArm => ({
  provider: 'github', kind: 'cost-and-tokens', availability: 'ok', unit: 'interactions', bandedSpendUsd: 0, unbandedSpendUsd: 0, unbandedNote: null,
  totalConsumption: null, consumptionCoveredSpendUsd: 0, series: [], contextWindow: null,
  bands: (['frontier', 'mid', 'economy', 'specialised', 'unclassified', 'no-model'] as const).map((band) => ({ band, spendUsd: 0, consumption: null, spendSharePct: null, consumptionSharePct: null })),
  ...over,
})
const exposure = (a: TierExposureArm): TierExposure => ({ window: { from: '2026-12-01', to: '2026-12-10' }, bandOrder: ['frontier', 'mid', 'economy', 'specialised', 'unclassified', 'no-model'], providers: [a] })
const card = (a: TierExposureArm) => mount(TierExposureCard, { props: { exposure: exposure(a) }, global: { stubs: { ClientOnly: { template: '<div><slot /></div>' }, ChartTrend: true, UiCard: { template: '<div><slot /></div>' } } } })

describe('The tier card: the day-grain note is shown where the row says so', () => {
  it('a Copilot arm banded by model shows the note only when day-grain money is in it', () => {
    const banded = arm({ bandedSpendUsd: 100, bands: arm({}).bands.map((b) => (b.band === 'frontier' ? { ...b, spendUsd: 100, spendSharePct: 1 } : b)) })
    expect(card(banded).find('[data-testid="exposure-day-grain-note-github"]').exists()).toBe(false)
    const withDayGrain = card({ ...banded, unbandedNote: DAY_GRAIN })
    expect(withDayGrain.get('[data-testid="exposure-day-grain-note-github"]').text()).toBe(DAY_GRAIN)
  })
  it('an arm that can only report day totals says it with the note from the row, never a fixed Copilot sentence', () => {
    const w = card(arm({ kind: 'mix-only', unbandedSpendUsd: 90, unbandedNote: DAY_GRAIN }))
    expect(w.get('[data-testid="exposure-unbanded-github"]').text()).toBe(`$90.00 reported whole. ${DAY_GRAIN}`)
    expect(w.text()).not.toContain('No model split exists')
  })
})
