// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, watch } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import RateCardsPage from '../../../app/pages/admin/rate-cards.vue'

const REGION = '9a1e0000-0000-4000-8000-00000000000a'
const CURRENT = '9a1e0000-0000-4000-8000-0000000000d1'
const RETIRED = '9a1e0000-0000-4000-8000-0000000000d2'

const card = (id: string, version: number, retired_at: string | null) => ({
  id,
  scope_key: 'anthropic:claude-code',
  region_id: null,
  region_code: null,
  cou_id: null,
  cou_name: null,
  cou_code: null,
  effective: '["2026-01-01 00:00:00+00","2099-01-01 00:00:00+00")',
  effective_from: '2026-01-01T00:00:00.000Z',
  effective_to: '2099-01-01T00:00:00.000Z',
  basis: 'list',
  provenance: {},
  version,
  retired_at,
  line_count: 40,
  in_use: true,
})

const STUBS = {
  UiPageHead: { template: '<div><slot name="actions" /></div>' },
  UiButton: { template: '<button type="button" v-bind="$attrs"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AdminPageSkeleton: { template: '<div />' },
  AdminDataTable: {
    props: ['rows', 'columns'],
    template: '<table><tbody><template v-for="(row, i) in rows" :key="i"><slot name="row" :row="row" :index="i" /></template></tbody></table>',
  },
  AdminResultToast: { template: '<div />' },
  M365PriceCard: { template: '<div />' },
  UiBadge: { template: '<span><slot /></span>' },
  RateCardPreview: { template: '<div />' },
  RateCardLines: {
    props: ['cardId', 'caption'],
    template: '<div :data-testid="`lines-stub-${cardId}`">{{ caption }}</div>',
  },
}

function mountPage(): VueWrapper {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: REGION, teammateId: 'x' }) }))
  vi.stubGlobal('useLazyFetch', (url: string) => ({
    data: ref(String(url).endsWith('/rate-cards') ? { rate_cards: [card(CURRENT, 2, null), card(RETIRED, 1, '2026-06-01 00:00:00+00')] } : null),
    error: ref(null),
    refresh: vi.fn(async () => {}),
  }))
  vi.stubGlobal('useResultToast', () => ({ toast: ref(null), flashToast: vi.fn(), dismissToast: vi.fn() }))
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal('$fetch', vi.fn())
  return mount(RateCardsPage, { global: { stubs: STUBS }, attachTo: document.body })
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('rate card lines on Admin > Rate cards', () => {
  it('opens and closes one card at a time from a button that says what it controls', async () => {
    const w = mountPage()
    await flushPromises()
    const toggle = w.get(`[data-testid="rate-card-lines-toggle-${CURRENT}"]`)
    expect(toggle.element.tagName).toBe('BUTTON')
    expect(toggle.text().replace(/\s+/g, ' ')).toBe('40 lines of Claude Code for all regions, version 2')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    const panelId = toggle.attributes('aria-controls')!
    expect(document.getElementById(panelId)).not.toBeNull()
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const panel = w.get(`#${panelId}`)
    expect(panel.get('td').attributes('colspan')).toBe('8')
    expect(panel.get(`[data-testid="lines-stub-${CURRENT}"]`).text()).toBe('Lines of Claude Code for all regions, version 2')
    expect(w.find(`[data-testid="lines-stub-${RETIRED}"]`).exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(false)
  })

  it("opens a retired card's lines the same way, so priced history can be checked", async () => {
    const w = mountPage()
    await flushPromises()
    await w.get(`[data-testid="rate-card-lines-toggle-${RETIRED}"]`).trigger('click')
    expect(w.get(`[data-testid="lines-stub-${RETIRED}"]`).text()).toBe('Lines of Claude Code for all regions, version 1')
    expect(w.find(`[data-testid="rate-card-retire-${RETIRED}"]`).exists()).toBe(false)
  })
})
