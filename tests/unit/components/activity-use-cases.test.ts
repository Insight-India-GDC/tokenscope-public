// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ActivityUseCases from '../../../app/components/admin/ActivityUseCases.vue'
import type { UseCaseRow } from '../../../app/components/admin/ActivityUseCases.vue'

const ACTIVITY = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const STD = '9a1e0000-0000-4000-8000-0000000000c1'
const MINE = '9a1e0000-0000-4000-8000-0000000000c2'
const OFF = '9a1e0000-0000-4000-8000-0000000000c3'

const row = (id: string, label: string, over: Partial<UseCaseRow> = {}): UseCaseRow => ({
  id, label, region_id: null, is_standard: true, sort_order: 0, is_active: true, scope: 'global', ...over,
})
const USE_CASES: UseCaseRow[] = [
  row(STD, 'bug fix'),
  row(MINE, 'migration', { region_id: REGION, is_standard: false, scope: 'region' }),
  row(OFF, 'spike', { region_id: REGION, is_standard: false, scope: 'region', is_active: false }),
]

function mountIt(useCases = USE_CASES, canEditStandard = false) {
  return mount(ActivityUseCases, {
    props: { activityId: ACTIVITY, activityLabel: 'Development', useCases, regionId: REGION, canEditStandard },
  })
}
const q = (w: ReturnType<typeof mountIt>, id: string) => w.find(`[data-testid="${id}"]`)

beforeEach(() => {
  vi.unstubAllGlobals()
})

describe('AdminActivityUseCases', () => {
  it('lists each use case, marks standard and inactive ones, and counts them in the summary', () => {
    const w = mountIt()
    expect(w.find('summary').text()).toBe('Use cases (3)')
    expect(q(w, `use-case-row-${STD}`).text()).toContain('Standard')
    expect(q(w, `use-case-row-${MINE}`).text()).not.toContain('Standard')
    expect(q(w, `use-case-row-${OFF}`).text()).toContain('Inactive')
    expect(q(w, `use-case-toggle-${OFF}`).text()).toBe('Reactivate')
  })

  it('a region admin cannot change a standard use case: it shows read-only, with no buttons', () => {
    const w = mountIt()
    expect(q(w, `use-case-readonly-${STD}`).exists()).toBe(true)
    expect(q(w, `use-case-rename-${STD}`).exists()).toBe(false)
    expect(q(w, `use-case-rename-${MINE}`).exists()).toBe(true)
    expect(mountIt(USE_CASES, true).find(`[data-testid="use-case-rename-${STD}"]`).exists()).toBe(true)
  })

  it('says so when an activity has none, and names the controls for assistive tech', () => {
    const w = mountIt([])
    expect(w.find('summary').text()).toBe('Use cases (none yet)')
    expect(q(w, `use-cases-empty-${ACTIVITY}`).text()).toContain('No use cases under Development yet')
    expect(w.find(`label[for="use-case-new-${ACTIVITY}"]`).text()).toContain('New use case under Development')
    expect(q(mountIt(), `use-case-toggle-${MINE}`).attributes('aria-label')).toBe('Deactivate the use case migration')
  })

  it('adds a region use case with the region id, then asks the page to refresh', async () => {
    const post = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', post)
    const w = mountIt()
    expect(q(w, `use-case-add-${ACTIVITY}`).attributes('disabled')).toBeDefined()
    await q(w, `use-case-new-label-${ACTIVITY}`).setValue('  hotfix ')
    await q(w, `use-case-add-form-${ACTIVITY}`).trigger('submit')
    await flushPromises()
    expect(post).toHaveBeenCalledWith(`/api/v1/admin/activity-types/${ACTIVITY}/use-cases`, {
      method: 'POST',
      body: { region_id: REGION, label: 'hotfix' },
    })
    expect(w.emitted('changed')).toHaveLength(1)
    expect(w.emitted('flash')?.[0]).toEqual(['ok', "Added the use case 'hotfix' under Development."])
  })

  it('shows the server reason beside the form when an add is refused, and does not refresh', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { data: { detail: 'A use case already exists.' } } }))
    const w = mountIt()
    await q(w, `use-case-new-label-${ACTIVITY}`).setValue('bug fix')
    await q(w, `use-case-add-form-${ACTIVITY}`).trigger('submit')
    await flushPromises()
    expect(q(w, `use-case-problem-${ACTIVITY}`).attributes('role')).toBe('alert')
    expect(q(w, `use-case-problem-${ACTIVITY}`).text()).toBe('A use case already exists.')
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('renames inline with Enter, and deactivates with one press', async () => {
    const send = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', send)
    const w = mountIt()
    await q(w, `use-case-rename-${MINE}`).trigger('click')
    const input = q(w, `use-case-edit-input-${MINE}`)
    expect((input.element as HTMLInputElement).value).toBe('migration')
    await input.setValue('data migration')
    await input.trigger('keyup.enter')
    await flushPromises()
    expect(send).toHaveBeenCalledWith(`/api/v1/admin/activity-types/${ACTIVITY}/use-cases/${MINE}`, {
      method: 'PATCH',
      body: { label: 'data migration' },
    })
    await q(w, `use-case-toggle-${MINE}`).trigger('click')
    await flushPromises()
    expect(send).toHaveBeenLastCalledWith(`/api/v1/admin/activity-types/${ACTIVITY}/use-cases/${MINE}`, {
      method: 'PATCH',
      body: { is_active: false },
    })
    expect(w.emitted('changed')).toHaveLength(2)
  })

  it('Escape leaves a rename without sending anything', async () => {
    const send = vi.fn()
    vi.stubGlobal('$fetch', send)
    const w = mountIt()
    await q(w, `use-case-rename-${MINE}`).trigger('click')
    await q(w, `use-case-edit-input-${MINE}`).trigger('keyup.esc')
    expect(q(w, `use-case-edit-input-${MINE}`).exists()).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
})
