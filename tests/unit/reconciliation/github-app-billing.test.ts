import { describe, it, expect, vi, beforeEach } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { resilientFetch } from '../../../server/utils/resilient-fetch'
import { GithubCopilotClient, appBillingDayComplete } from '../../../server/reconciliation/adapters/github-client'
import { GithubAppAuth } from '../../../server/reconciliation/adapters/github-app-auth'
import { billingWithinTolerance, decideBillingPersonDay, orderBillingTasks } from '../../../server/reconciliation/adapters/github-app-billing'

vi.mock('../../../server/utils/resilient-fetch', () => ({ resilientFetch: vi.fn() }))
const mockFetch = resilientFetch as unknown as ReturnType<typeof vi.fn>

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
})
const base64Pem = Buffer.from(privateKey).toString('base64')
const DATE = { year: 2026, month: 6, day: 8 }
const item = (over: Record<string, unknown> = {}) => ({ model: 'Claude Sonnet 5.5', grossQuantity: 10, grossAmount: 0.1, ...over })
const good = (usageItems: unknown[] = [item()], extra: Record<string, unknown> = {}) => ({ timePeriod: DATE, enterprise: 'e', user: 'Login-A', usageItems, ...extra })

function res(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

beforeEach(() => {
  mockFetch.mockReset()
})

describe('appBillingDayComplete', () => {
  it('accepts a whole day for the asked person and refuses every malformed shape', () => {
    expect(appBillingDayComplete(good(), DATE, 'login-a')).toBe(true)
    expect(appBillingDayComplete(good([]), DATE, 'login-a')).toBe(true)
    expect(appBillingDayComplete(good([item({ model: '' })]), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item({ model: undefined })]), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item({ grossQuantity: -1 })]), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item({ grossAmount: 'x' })]), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item({ netAmount: -3 })]), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item()], { timePeriod: { ...DATE, day: 9 } }), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete({ usageItems: [item()] }, DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete(good([item()], { user: 'someone-else' }), DATE, 'login-a')).toBe(false)
    expect(appBillingDayComplete({ timePeriod: DATE, usageItems: 'x' }, DATE, null)).toBe(false)
  })
})

describe('decideBillingPersonDay', () => {
  const ok = (credits: number) => ({ status: 'ok' as const, items: [], credits, usd: credits / 100 })
  const value = (credits: number) => ({ kind: 'value' as const, credits })
  const absent = { kind: 'absent' as const }
  const base = { storedSplit: false, storedAny: false, attempted: true }
  it('splits when billing agrees with metrics within the tolerance, or the complete report does not list the person', () => {
    expect(decideBillingPersonDay({ ...base, billing: ok(100), metrics: value(100.9) })).toEqual({ action: 'split' })
    expect(decideBillingPersonDay({ ...base, billing: ok(10000), metrics: value(10090) })).toEqual({ action: 'split' })
    expect(decideBillingPersonDay({ ...base, billing: ok(40), metrics: absent })).toEqual({ action: 'split' })
  })
  it('holds what is stored, or falls back to metrics where nothing is, on disagreement, an empty answer, a failure and unreadable metrics', () => {
    expect(billingWithinTolerance(100, 102)).toBe(false)
    expect(decideBillingPersonDay({ ...base, storedSplit: true, billing: ok(100), metrics: value(150) })).toEqual({ action: 'hold', reason: 'disagrees' })
    expect(decideBillingPersonDay({ ...base, storedAny: true, billing: ok(100), metrics: value(150) })).toEqual({ action: 'hold', reason: 'disagrees' })
    expect(decideBillingPersonDay({ ...base, billing: ok(100), metrics: value(150) })).toEqual({ action: 'metrics', reason: 'disagrees' })
    expect(decideBillingPersonDay({ ...base, storedSplit: true, billing: ok(0), metrics: value(50) })).toEqual({ action: 'hold', reason: 'billing-empty' })
    expect(decideBillingPersonDay({ ...base, storedAny: true, billing: ok(0), metrics: value(0.5) })).toEqual({ action: 'hold', reason: 'billing-empty' })
    expect(decideBillingPersonDay({ ...base, storedSplit: true, billing: { status: 'failed', reason: 'error' }, metrics: value(50) })).toEqual({ action: 'hold', reason: 'billing-failed' })
    expect(decideBillingPersonDay({ ...base, storedAny: true, billing: ok(100), metrics: { kind: 'unknown' } })).toEqual({ action: 'hold', reason: 'metrics-unreadable' })
    expect(decideBillingPersonDay({ ...base, billing: undefined, metrics: value(50) })).toEqual({ action: 'metrics', reason: 'billing-deferred' })
  })
  it('a missing permission falls back to the metrics line over a stored one-line day, but never over a stored split', () => {
    const denied = { status: 'failed' as const, reason: 'denied' as const }
    expect(decideBillingPersonDay({ ...base, storedAny: true, billing: denied, metrics: value(50) })).toEqual({ action: 'metrics', reason: 'billing-denied' })
    expect(decideBillingPersonDay({ ...base, storedAny: true, storedSplit: true, billing: denied, metrics: value(50) })).toEqual({ action: 'hold', reason: 'billing-denied' })
  })
  it('does not treat an empty answer as a zero unless metrics says exactly zero', () => {
    expect(decideBillingPersonDay({ ...base, billing: ok(0), metrics: absent })).toEqual({ action: 'none' })
    expect(decideBillingPersonDay({ ...base, billing: ok(0), metrics: value(0) })).toEqual({ action: 'zero' })
  })
})

describe('orderBillingTasks', () => {
  const tasks = Array.from({ length: 40 }, (_, i) => i)
  const split = (n: number) => n % 5 === 0
  it('puts person-days with no split first, and draws a different head each hour', () => {
    const one = orderBillingTasks(tasks, split, 100)
    expect(one.slice(0, 32).every((n) => !split(n))).toBe(true)
    expect(one.slice(32).every(split)).toBe(true)
    expect([...one].sort((x, y) => x - y)).toEqual(tasks)
    const heads = new Set([100, 101, 102, 103].map((seed) => orderBillingTasks(tasks, split, seed).slice(0, 4).join()))
    expect(heads.size).toBeGreaterThan(1)
    expect(orderBillingTasks(tasks, split, 100)).toEqual(one)
  })
})

describe('GithubCopilotClient.getUserDayBilling', () => {
  const client = () => GithubCopilotClient.withApp('ent', new GithubAppAuth('424242', base64Pem))
  const route = (billing: Response) =>
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/installation')) return res(200, { id: 7 })
      if (url.includes('/access_tokens')) return res(201, { token: 'ghs_x', expires_at: new Date(Date.now() + 3600_000).toISOString() })
      return billing
    })

  it('keeps a 403 as 403 and names the permission, instead of a wrapped 502', async () => {
    route(res(403, {}))
    await expect(client().getUserDayBilling('login-a', DATE)).rejects.toMatchObject({
      statusCode: 403,
      data: { upstreamStatus: 403, detail: expect.stringContaining('enterprise_billing: read') },
    })
  })

  it('wraps a 5xx as 502 and keeps the upstream status', async () => {
    route(res(500, {}))
    await expect(client().getUserDayBilling('login-a', DATE)).rejects.toMatchObject({ statusCode: 502, data: { upstreamStatus: 500 } })
  })

  it('asks for the person and the day, and marks a whole answer complete', async () => {
    route(res(200, good()))
    const r = await client().getUserDayBilling('login-a', DATE)
    expect(r.complete).toBe(true)
    expect(r.usageItems).toHaveLength(1)
    const url = mockFetch.mock.calls.map((c) => String(c[0])).find((u) => u.includes('ai_credit/usage'))!
    expect(url).toContain('user=login-a&year=2026&month=6&day=8')
  })
})
