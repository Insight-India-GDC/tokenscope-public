// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import ProjectSpendLines from '../../../app/components/projects/ProjectSpendLines.vue'
import type { BudgetSpendLine, BudgetSpendLinesResponse } from '../../../shared/usage/budget-spend-lines'

const line = (over: Partial<BudgetSpendLine>): BudgetSpendLine => ({
  kind: 'session', session_id: 's1', key: 's1', teammate_id: 'p1', display_name: 'Bob',
  tool: 'claude-code', tool_label: 'Claude Code', source: 'session-telemetry', source_label: 'Session',
  first_at: '2026-05-06T00:00:00Z', last_at: '2026-05-06T02:00:00Z', day: null, surface: null, surface_label: null,
  cost_usd: '325.00', tokens: 90000, lifetime_cost_usd: '365.00',
  activities: [{ activity: 'feature-dev', cost_usd: '300.00' }, { activity: 'debugging', cost_usd: '25.00' }],
  bases: [{ basis: 'person-tag', cost_usd: '325.00' }], how: 'Tagged by the person',
  ...over,
})
const body = (lines: BudgetSpendLine[]): BudgetSpendLinesResponse => ({
  project: { id: 'x', code: 'P', display_name: 'P' }, window: { from: '2026-05-01', to: '2026-05-31', is_month: true, month: '2026-05' },
  lines, more: false, limit: 500, total_usd: '402.00', listed_usd: '402.00',
})

const LINES = [
  line({}),
  line({ kind: 'source-day', session_id: null, key: 'b', teammate_id: 'p2', display_name: 'Alice', tool: 'copilot-cli', tool_label: 'Copilot', surface: 'code-review', surface_label: 'Code review',
    source: 'provider-reconciled', source_label: "The provider's usage report (no session)", first_at: null, last_at: null, day: '2026-05-10', cost_usd: '77.00', lifetime_cost_usd: '77.00',
    activities: [{ activity: null, cost_usd: '77.00' }], how: "GitHub's usage report for Alice's seat (gross), Code review. The person's default for Copilot days with no repository" }),
]

beforeEach(() => {
  vi.stubGlobal('useFetch', () => ({ data: ref(body(LINES)), error: ref(null), pending: ref(false), refresh: vi.fn() }))
})
afterEach(() => vi.unstubAllGlobals())

const mountIt = () =>
  mount(ProjectSpendLines, {
    props: { base: '/api/v1/reports/project/P', windowQuery: {}, viewer: 'manager' },
    global: { stubs: { UiCard: { template: '<div><slot /></div>' }, UiEyebrow: { template: '<div><slot /></div>' }, UiEmptyState: true } },
  })

describe('What makes up this spend', () => {
  it('shows a session and a provider-billed day with how each got here, and the lifetime of a resumed session', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.findAll('[data-testid^="spend-line-session"], [data-testid^="spend-line-source-day"]')).toHaveLength(2)
    expect(w.text()).toContain("GitHub's usage report for Alice's seat (gross), Code review")
    expect(w.find('[data-testid="spend-line-lifetime"]').text()).toContain('$365')
    expect(w.text()).toContain('May 10, 2026')
  })

  it('filters by person, tool and activity, and an activity filter narrows a line to its part', async () => {
    const w = mountIt()
    await flushPromises()
    await w.find('[data-testid="spend-lines-person"]').setValue('p2')
    expect(w.findAll('tbody tr')).toHaveLength(1)
    await w.find('[data-testid="spend-lines-reset"]').trigger('click')
    await w.find('[data-testid="spend-lines-tool"]').setValue('claude-code')
    expect(w.findAll('tbody tr')).toHaveLength(1)
    await w.find('[data-testid="spend-lines-reset"]').trigger('click')
    await w.setProps({ activity: 'debugging' })
    expect(w.findAll('tbody tr')).toHaveLength(1)
    expect(w.find('tbody tr').text()).toContain('$25')
    await w.setProps({ activity: 'No activity' })
    expect(w.findAll('tbody tr')).toHaveLength(1)
    expect(w.find('tbody tr').text()).toContain('Alice')
  })
})
