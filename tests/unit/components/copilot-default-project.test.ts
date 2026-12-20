// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import CopilotDefaultProject from '../../../app/components/account/CopilotDefaultProject.vue'

const STUBS = { UiButton: { template: '<button v-bind="$attrs"><slot /></button>' } }

function mountWith(read: { data: unknown; error?: unknown }) {
  const refresh = vi.fn()
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(read.data), error: ref(read.error ?? null), refresh }))
  return { w: mount(CopilotDefaultProject, { global: { stubs: STUBS } }), refresh }
}

vi.mock('../../../app/composables/useMyProjects', () => ({
  useMyProjects: () => ({ data: ref({ projects: [{ id: 'p1', code: 'A-1', display_name: 'Alpha' }] }) }),
}))

beforeEach(() => {
  vi.unstubAllGlobals()
})

describe('CopilotDefaultProject', () => {
  it('says a failed read is a failure, never "None set", and offers no change until it reads', async () => {
    const { w, refresh } = mountWith({ data: null, error: new Error('500') })
    expect(w.find('[data-testid="copilot-default-load-error"]').exists()).toBe(true)
    expect(w.find('[data-testid="copilot-default-none"]').exists()).toBe(false)
    expect(w.find('[data-testid="copilot-default-off"]').exists()).toBe(false)
    expect(w.find('[data-testid="copilot-default-select"]').exists()).toBe(false)
    await w.get('[data-testid="copilot-default-retry"]').trigger('click')
    expect(refresh).toHaveBeenCalled()
  })

  it('shows loading, not "None set", while the read is pending', () => {
    const { w } = mountWith({ data: null })
    expect(w.find('[data-testid="copilot-default-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="copilot-default-none"]').exists()).toBe(false)
    expect(w.find('[data-testid="copilot-default-select"]').exists()).toBe(false)
  })

  it('shows the current default with Clear once read', () => {
    const { w } = mountWith({ data: { project: { id: 'p1', code: 'A-1', name: 'Alpha' }, set_at: '2026-12-01T00:00:00Z', available: true } })
    expect(w.get('[data-testid="copilot-default-current"]').text()).toContain('Alpha')
    expect(w.find('[data-testid="copilot-default-clear"]').exists()).toBe(true)
  })

  it('shows "None set" only after a successful read with no default', () => {
    const { w } = mountWith({ data: { project: null, set_at: null, available: true } })
    expect(w.find('[data-testid="copilot-default-none"]').exists()).toBe(true)
    expect(w.find('[data-testid="copilot-default-select"]').exists()).toBe(true)
  })

  it('says the organisation switch is off when the read says so', () => {
    const { w } = mountWith({ data: { project: null, set_at: null, available: false } })
    expect(w.find('[data-testid="copilot-default-off"]').exists()).toBe(true)
    expect(w.find('[data-testid="copilot-default-select"]').exists()).toBe(false)
    expect(w.get('[data-testid="copilot-default-off"]').text()).toContain('auto-classification switched off')
  })

  it('gives the date while the switch is waiting for it, and never calls it switched off', () => {
    const { w } = mountWith({ data: { project: null, set_at: null, available: false, turns_on: '2026-12-21T00:00:00Z' } })
    const text = w.get('[data-testid="copilot-default-off"]').text()
    expect(text).toContain('Auto-classification turns on')
    expect(text).toContain('2026')
    expect(text).not.toContain('switched off')
  })
})
