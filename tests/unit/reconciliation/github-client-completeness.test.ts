import { describe, it, expect } from 'vitest'
import { aiCreditUsageComplete } from '../../../server/reconciliation/adapters/github-client'

const DAY = { year: 2026, month: 12, day: 10 }
const item = (over: Record<string, unknown> = {}) => ({ product: 'copilot', sku: 'copilot_premium_request', grossQuantity: 3, grossAmount: 0.12, ...over })

describe('aiCreditUsageComplete: a PAT login-day is asserted only when GitHub returned it whole', () => {
  it('a day with items, or an empty items array, is whole', () => {
    expect(aiCreditUsageComplete({ usageItems: [item()] }, DAY)).toBe(true)
    expect(aiCreditUsageComplete({ usageItems: [] }, DAY)).toBe(true)
    expect(aiCreditUsageComplete({ timePeriod: { year: 2026, month: 12, day: 10 }, usageItems: [] }, DAY)).toBe(true)
    expect(aiCreditUsageComplete({ usageItems: [item({ grossQuantity: 0, grossAmount: 0 })] }, DAY)).toBe(true)
  })

  it('a body without a usageItems array is not', () => {
    expect(aiCreditUsageComplete({}, DAY)).toBe(false)
    expect(aiCreditUsageComplete({ usageItems: null }, DAY)).toBe(false)
    expect(aiCreditUsageComplete({ usageItems: {} }, DAY)).toBe(false)
    expect(aiCreditUsageComplete(null, DAY)).toBe(false)
    expect(aiCreditUsageComplete('[]', DAY)).toBe(false)
  })

  it('a body for another day is not', () => {
    expect(aiCreditUsageComplete({ timePeriod: { year: 2026, month: 12, day: 9 }, usageItems: [] }, DAY)).toBe(false)
    expect(aiCreditUsageComplete({ timePeriod: { year: 2026, month: 11 }, usageItems: [] }, DAY)).toBe(false)
    expect(aiCreditUsageComplete({ timePeriod: 'today', usageItems: [] }, DAY)).toBe(false)
  })

  it('a time period that names no full day is not', () => {
    expect(aiCreditUsageComplete({ timePeriod: { year: 2026, month: 12 }, usageItems: [] }, DAY)).toBe(false)
    expect(aiCreditUsageComplete({ timePeriod: {}, usageItems: [] }, DAY)).toBe(false)
  })

  it('an item without a non-negative finite gross quantity and amount is not', () => {
    for (const bad of [
      { grossQuantity: undefined },
      { grossAmount: undefined },
      { grossQuantity: -1 },
      { grossAmount: -0.5 },
      { grossQuantity: '3' },
      { grossAmount: Number.NaN },
    ]) {
      expect(aiCreditUsageComplete({ usageItems: [item(), item(bad)] }, DAY)).toBe(false)
    }
    expect(aiCreditUsageComplete({ usageItems: [null] }, DAY)).toBe(false)
  })
})
