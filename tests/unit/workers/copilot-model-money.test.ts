import { describe, it, expect } from 'vitest'
import { allocateModelMoney, appBillingItems, type BillingItemFacts } from '../../../server/workers/copilot-model-money'

const it1 = (model: string, amountUsd: number): BillingItemFacts => ({ model, amountUsd, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, hasTokens: false })
const sum = (m: Map<string, number>) => Math.round([...m.values()].reduce((a, b) => a + b, 0) * 1e6)

describe('allocateModelMoney', () => {
  it('adds up to the ledger to the micro-dollar, the residual going to the largest model', () => {
    const m = allocateModelMoney([it1('b', 2.0000004), it1('a', 1.0000004)], 3.000001)!
    expect(sum(m)).toBe(3_000_001)
    expect(m.get('b')).toBe(2.000001)
    expect(m.get('a')).toBe(1)
  })

  it('does not depend on the order of the items, and ties go to the first name', () => {
    const a = allocateModelMoney([it1('x', 1), it1('y', 1)], 2.000001)!
    const b = allocateModelMoney([it1('y', 1), it1('x', 1)], 2.000001)!
    expect([...a]).toEqual([...b])
    expect(a.get('x')).toBe(1.000001)
  })

  it('sums the items of one model, and leaves out a model that is free', () => {
    const m = allocateModelMoney([it1('a', 0.25), it1('a', 0.25), it1('free', 0)], 0.5)!
    expect([...m]).toEqual([['a', 0.5]])
  })

  it('answers null when the items do not explain the ledger, or there is nothing to split', () => {
    expect(allocateModelMoney([it1('a', 1)], 1.05)).toBeNull()
    expect(allocateModelMoney([], 0)).toBeNull()
    expect(allocateModelMoney([it1('a', 1)], Number.NaN)).toBeNull()
  })
})

describe('appBillingItems', () => {
  const raw = (items: unknown[], via: string | null = 'app-billing') => ({ login: 'x', via, items })

  it('reads items from one envelope or an array of them, with image tokens left out of input and output', () => {
    const items = appBillingItems([
      raw([{ model: ' GPT-5 ', grossAmount: 1.5, tokenInput: 10, tokenImageInput: 2, tokenOutput: 3, tokenImageOutput: 1, tokenCacheRead: 4, tokenCacheWrite: 5 }]),
      raw([{ model: 'o', grossAmount: 1 }]),
    ])
    expect(items).toEqual([
      { model: 'GPT-5', amountUsd: 1.5, input: 10, output: 3, cacheRead: 4, cacheWrite: 5, hasTokens: true },
      { model: 'o', amountUsd: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, hasTokens: false },
    ])
  })

  it('is null for a PAT row, a metrics line, or an item with no model', () => {
    expect(appBillingItems(raw([{ model: 'a', grossAmount: 1 }], null))).toBeNull()
    expect(appBillingItems({ login: 'x', record: {} })).toBeNull()
    expect(appBillingItems(raw([{ grossAmount: 1 }]))).toBeNull()
  })
})
