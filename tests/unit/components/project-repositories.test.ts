// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ProjectRepositories from '../../../app/components/projects/ProjectRepositories.vue'

const PROJECT = '9a1e0000-0000-4000-8000-0000000000a1'
const BINDING = '9a1e0000-0000-4000-8000-0000000000e1'

const row = (over: Record<string, unknown> = {}) => ({
  id: BINDING,
  repository: 'acme/web-app',
  host: 'github.com',
  bound_at: '2026-12-12T23:30:00.000Z',
  bound_by_name: 'Ava Manager',
  ...over,
})

function mountCard(repositories: unknown[], fetchImpl: (...a: unknown[]) => unknown = vi.fn().mockResolvedValue({}), failed = false) {
  const refresh = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('$fetch', fetchImpl)
  vi.stubGlobal('useFetch', () => ({ data: ref({ repositories }), refresh, status: ref(failed ? 'error' : 'success'), error: ref(failed ? new Error('down') : null) }))
  const w = mount(ProjectRepositories, {
    props: { projectId: PROJECT },
    global: {
      stubs: { UiButton: { props: ['disabled', 'type'], emits: ['click'], template: '<button :type="type" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' } },
    },
  })
  return { w, refresh, fetchImpl }
}

afterEach(() => vi.unstubAllGlobals())

describe('ProjectRepositories (the Manage card)', () => {
  it('names each repository with its UTC bound-on day and who bound it', () => {
    const { w } = mountCard([row()])
    expect(w.find('h3').text()).toBe('Repositories')
    const line = w.find(`[data-testid="manage-repository-${BINDING}"]`).text()
    expect(line).toContain('acme/web-app, bound 12 Dec 2026 by Ava Manager')
  })

  it('says so when a repository was bound from Home and has no name yet', () => {
    const { w } = mountCard([row({ repository: null })])
    expect(w.find(`[data-testid="manage-repository-${BINDING}"]`).text()).toContain('A repository bound from Home (name not set yet), bound 12 Dec 2026')
  })

  it('a failed list shows an error with Retry, never the empty state', async () => {
    const { w, refresh } = mountCard([], undefined, true)
    expect(w.find('[data-testid="manage-repositories-load-error"]').text()).toContain('Could not load')
    expect(w.find('[data-testid="manage-repositories-empty"]').exists()).toBe(false)
    await w.find('[data-testid="manage-repositories-retry"]').trigger('click')
    expect(refresh).toHaveBeenCalled()
  })

  it('shows an empty state when nothing is bound', () => {
    const { w } = mountCard([])
    expect(w.find('[data-testid="manage-repositories-empty"]').exists()).toBe(true)
    expect(w.find('li').exists()).toBe(false)
  })

  it('adds what was typed (owner/name or a URL), clears the field and reloads', async () => {
    const { w, refresh, fetchImpl } = mountCard([])
    await w.find('[data-testid="manage-repository-input"]').setValue('  git@github.com:acme/web-app.git ')
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(fetchImpl).toHaveBeenCalledWith(`/api/v1/projects/${PROJECT}/repositories`, { method: 'POST', body: { repository: 'git@github.com:acme/web-app.git' } })
    expect((w.find('[data-testid="manage-repository-input"]').element as HTMLInputElement).value).toBe('')
    expect(refresh).toHaveBeenCalled()
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it("shows the server's refusal inline, naming the other project", async () => {
    const refusal = Object.assign(new Error('409'), { statusCode: 409, data: { data: { detail: 'acme/web-app is already bound to project OTHER-1.' } } })
    const { w } = mountCard([], vi.fn().mockRejectedValue(refusal))
    await w.find('[data-testid="manage-repository-input"]').setValue('acme/web-app')
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(w.find('[data-testid="manage-repository-error"]').text()).toContain('OTHER-1')
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('removes a repository with its Remove button', async () => {
    const { w, fetchImpl } = mountCard([row()])
    await w.find(`[data-testid="manage-repository-remove-${BINDING}"]`).trigger('click')
    await flushPromises()
    expect(fetchImpl).toHaveBeenCalledWith(`/api/v1/projects/${PROJECT}/repositories/${BINDING}`, { method: 'DELETE' })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('will not add an empty field', () => {
    const { w } = mountCard([])
    expect(w.find('[data-testid="manage-repository-add"]').attributes('disabled')).toBeDefined()
  })
})
