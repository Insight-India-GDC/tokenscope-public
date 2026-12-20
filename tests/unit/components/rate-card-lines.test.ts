// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import RateCardLines from '../../../app/components/admin/RateCardLines.vue'
import type { RateCardLine } from '../../../shared/admin/rate-card-line-table'

const CARD = '9a1e0000-0000-4000-8000-0000000000d1'
const UNITS = ['input', 'output', 'cache-read', 'cache-write']
const OPUS = ['4.00000000', '20.00000000', '0.20000000', '5.00000000']
const FALLBACK = ['3.00000000', '15.00000000', '0.30000000', '3.75000000']
const lines = (model: string | null, costs: string[]): RateCardLine[] =>
  UNITS.map((unit, i) => ({ unit, unit_qty: '1000000', unit_cost_usd: costs[i]!, model }))

function mountWith(fetcher: (url: string) => Promise<unknown>) {
  const fetchMock = vi.fn(fetcher)
  vi.stubGlobal('$fetch', fetchMock)
  const w = mount(RateCardLines, { props: { cardId: CARD, caption: 'Lines of Claude Code for all regions, version 1' } })
  return { w, fetchMock }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RateCardLines', () => {
  it('reads one row per model, the model-less lines as the fallback, with the four units per 1M tokens', async () => {
    const { w, fetchMock } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [...lines(null, FALLBACK), ...lines('claude-opus-5-5', OPUS)],
    }))
    expect(w.text()).toContain('Loading the lines')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/admin/rate-cards/${CARD}/lines`)
    expect(w.text()).toContain('US dollars per 1M tokens, as stored on the card.')
    expect(w.get('caption').text()).toBe('Lines of Claude Code for all regions, version 1')
    expect(w.findAll('th[scope="col"]').map((h) => h.text())).toEqual(['Model', 'Input', 'Output', 'Cache read', 'Cache write'])
    const opus = w.get('[data-testid="rate-card-line-row-claude-opus-5-5"]')
    expect(opus.get('th[scope="row"]').text().replace(/\s+/g, ' ')).toBe('Opus 5.5 claude-opus-5-5')
    expect(opus.findAll('td').map((c) => c.text())).toEqual(['$4.00', '$20.00', '$0.20', '$5.00'])
    const rows = w.findAll('tbody tr')
    expect(rows.at(-1)!.get('th').text()).toBe('Fallback for other models and units')
    expect(rows.at(-1)!.findAll('td').map((c) => c.text())).toEqual(['$3.00', '$15.00', '$0.30', '$3.75'])
  })

  it('says Fallback where the fallback line prices a unit a model has no line for', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [{ unit: 'input', unit_qty: '1000000', unit_cost_usd: '0.10000000', model: 'claude-haiku-5-5' }, ...lines(null, FALLBACK)],
    }))
    await flushPromises()
    const haiku = w.get('[data-testid="rate-card-line-row-claude-haiku-5-5"]')
    expect(haiku.findAll('td').map((c) => c.text())).toEqual(['$0.10', 'Fallback', 'Fallback', 'Fallback'])
  })

  it('says No line where neither the model nor the fallback prices a unit', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [
        { unit: 'input', unit_qty: '1000000', unit_cost_usd: '0.10000000', model: 'claude-haiku-5-5' },
        { unit: 'cache-read', unit_qty: '1000000', unit_cost_usd: '0.20000000', model: 'claude-opus-5-5' },
        { unit: 'output', unit_qty: '1000000', unit_cost_usd: '15.00000000', model: null },
      ],
    }))
    await flushPromises()
    const haiku = w.get('[data-testid="rate-card-line-row-claude-haiku-5-5"]')
    expect(haiku.findAll('td').map((c) => c.text())).toEqual(['$0.10', 'Fallback', 'No line'])
  })

  it('says so when the card has no lines', async () => {
    const { w } = mountWith(async () => ({ rate_card_id: CARD, lines: [] }))
    await flushPromises()
    expect(w.get(`[data-testid="rate-card-lines-empty-${CARD}"]`).text()).toBe('This card has no lines, so it prices nothing.')
    expect(w.find('table').exists()).toBe(false)
  })

  it('shows the error with a Retry that loads the lines again', async () => {
    let fail = true
    const { w, fetchMock } = mountWith(async () => {
      if (fail) throw new Error('boom')
      return { rate_card_id: CARD, lines: lines('claude-opus-5-5', OPUS) }
    })
    await flushPromises()
    const err = w.get(`[data-testid="rate-card-lines-error-${CARD}"]`)
    expect(err.attributes('role')).toBe('alert')
    expect(err.text()).toContain("Couldn't load this card's lines")
    expect(w.find('table').exists()).toBe(false)
    fail = false
    await w.get(`[data-testid="rate-card-lines-error-${CARD}-retry"]`).trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(w.find(`[data-testid="rate-card-lines-error-${CARD}"]`).exists()).toBe(false)
    expect(w.findAll('tbody tr')).toHaveLength(1)
  })
})
