// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ClassificationRulesCard from '../../../app/components/admin/ClassificationRulesCard.vue'
import ClassificationSwitchCard from '../../../app/components/admin/ClassificationSwitchCard.vue'
import ClassificationHealthCard from '../../../app/components/admin/ClassificationHealthCard.vue'
import type {
  ClassificationHealth,
  ClassificationRuleRow,
} from '../../../shared/classification/rules'

const A = '9a1e0000-0000-4000-8000-00000000000a'
const B = '9a1e0000-0000-4000-8000-00000000000b'
const rules: ClassificationRuleRow[] = [
  {
    id: A,
    field: 'path',
    match_type: 'glob',
    pattern: 'migrations/**',
    activity: 'Development',
    use_case: null,
  },
  {
    id: B,
    field: 'branch',
    match_type: 'prefix',
    pattern: 'hotfix/',
    activity: 'Maintenance',
    use_case: 'Bug fix',
  },
]
const vocabulary = [
  { label: 'Development', use_cases: ['Feature'] },
  { label: 'Maintenance', use_cases: ['Bug fix'] },
]

const fetchMock = vi.fn()
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({})
  vi.stubGlobal('$fetch', fetchMock)
})

const q = (w: ReturnType<typeof mount>, id: string) => w.find(`[data-testid="${id}"]`)

describe('the rules card', () => {
  const mountCard = () =>
    mount(ClassificationRulesCard, { props: { rules, limit: 200, vocabulary } })

  it('lists the rules in order as sentences', () => {
    const w = mountCard()
    const rows = w.findAll('[data-testid="classification-rule-list"] li')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('File path matches migrations/**: Development')
    expect(rows[1]!.text()).toContain('Branch name starts with hotfix/: Maintenance, Bug fix')
  })

  it('refuses a regular expression before sending anything', async () => {
    const w = mountCard()
    await w.find('#rule-pattern').setValue('(a|b)*')
    await w.find('#rule-activity').setValue('Development')
    expect(q(w, 'classification-rule-problem').text()).toMatch(/regular expression/)
    expect(q(w, 'classification-rule-save').attributes('disabled')).toBeDefined()
    await q(w, 'classification-rule-form').trigger('submit')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends a new rule, with the use case left out as null', async () => {
    const w = mountCard()
    await w.find('#rule-pattern').setValue('docs/**')
    await w.find('#rule-activity').setValue('Development')
    await q(w, 'classification-rule-form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/classification/rules', {
      method: 'POST',
      body: {
        field: 'path',
        match_type: 'glob',
        pattern: 'docs/**',
        activity: 'Development',
        use_case: null,
      },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('moves a rule down by sending the whole new order', async () => {
    const w = mountCard()
    await w.find('[aria-label="Move rule 1 down"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/classification/rules/order', {
      method: 'PUT',
      body: { ids: [B, A] },
    })
  })

  it('asks twice before deleting', async () => {
    const w = mountCard()
    await w.find('[aria-label="Delete rule 1"]').trigger('click')
    expect(fetchMock).not.toHaveBeenCalled()
    await q(w, 'classification-rule-delete-confirm').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/admin/classification/rules/${A}`, {
      method: 'DELETE',
    })
  })

  it('stops adding at the limit', () => {
    const w = mount(ClassificationRulesCard, { props: { rules, limit: 2, vocabulary } })
    expect(w.text()).toContain('You have 2 rules')
    expect(q(w, 'classification-rule-save').attributes('disabled')).toBeDefined()
  })
})

describe('the switch card', () => {
  it('offers keep-it-off while the date is ahead, and turning on now', async () => {
    const w = mount(ClassificationSwitchCard, {
      props: { value: { state: 'pending', on_from: '2026-12-19T00:00:00.000Z' } },
    })
    expect(q(w, 'classification-switch-headline').text()).toMatch(/turns on/)
    expect(q(w, 'classification-keep-off').text()).toBe('Keep it off')
    await q(w, 'classification-keep-off').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/classification/switch', {
      method: 'PUT',
      body: { action: 'keep-off' },
    })
    expect(q(w, 'classification-on-now').exists()).toBe(true)
  })

  it('when on, offers only turning off; when off, only turning on', () => {
    const on = mount(ClassificationSwitchCard, { props: { value: { state: 'on', on_from: null } } })
    expect(q(on, 'classification-keep-off').text()).toBe('Turn off')
    expect(q(on, 'classification-on-now').exists()).toBe(false)
    const off = mount(ClassificationSwitchCard, {
      props: { value: { state: 'off', on_from: null } },
    })
    expect(q(off, 'classification-keep-off').exists()).toBe(false)
    expect(q(off, 'classification-on-now').exists()).toBe(true)
  })

  it('says what is read and sent', () => {
    const w = mount(ClassificationSwitchCard, { props: { value: { state: 'on', on_from: null } } })
    expect(q(w, 'classification-notice').text()).toMatch(/never leave the machine/)
  })
})

describe('the health card', () => {
  const health: ClassificationHealth = {
    from: '2026-11-12',
    through: '2026-12-11',
    targets: { placed: 0.8, classified: 0.6 },
    tools: [
      {
        tool: 'claude-code',
        spend_usd: 100,
        with_project_usd: 85,
        with_activity_usd: 40,
        placed_share: 0.85,
        classified_share: 0.4,
        late_drops: 3,
      },
      {
        tool: 'copilot',
        spend_usd: 0,
        with_project_usd: 0,
        with_activity_usd: 0,
        placed_share: null,
        classified_share: null,
        late_drops: 0,
      },
    ],
  }

  it('shows shares against the targets, and "No spend yet" when a tool has none', () => {
    const w = mount(ClassificationHealthCard, { props: { health } })
    expect(q(w, 'classification-health-claude-code-placed').text()).toContain('85%')
    expect(q(w, 'classification-health-claude-code-placed').text()).toContain('On target')
    expect(q(w, 'classification-health-claude-code-classified').text()).toContain('Below target')
    expect(q(w, 'classification-health-claude-code-late').text()).toBe('3')
    expect(q(w, 'classification-health-copilot-empty').text()).toBe('No spend yet')
  })
})
