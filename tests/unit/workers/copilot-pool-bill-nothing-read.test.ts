import { describe, it, expect, vi } from 'vitest'
import { consola } from 'consola'
import { PgDialect } from 'drizzle-orm/pg-core'
import { ZodError, z } from 'zod'
import { failIfNothingRead, failureClass, runCopilotPoolBill, type BillingReportClient } from '../../../server/workers/copilot-pool-bill'
import { CopilotOverageConservationError } from '../../../server/governance/copilot-overage-allocation'

type Result = Parameters<typeof failIfNothingRead>[0]
const result = (over: Partial<Result>) =>
  ({ enterprisesRun: 0, enterprisesErrored: 0, readFailureStatuses: '', failureReasons: '', ...over }) as Result

describe('failIfNothingRead', () => {
  it('fails a run whose billing reads all failed, naming each month, phase and cause', () => {
    expect(() =>
      failIfNothingRead(result({ enterprisesErrored: 2, readFailureStatuses: '403', failureReasons: '2026-11 read HTTP 403; 2026-12 read HTTP 403' })),
    ).toThrow(
      'no pooled billing month could be read and saved: 2 credential, read or save failure(s) (2026-11 read HTTP 403; 2026-12 read HTTP 403)',
    )
  })

  it('fails a run whose reads succeeded but whose every save failed, since enterprisesRun counts only saved work', () => {
    expect(() => failIfNothingRead(result({ enterprisesErrored: 1, failureReasons: '2026-11 save code 22P02' }))).toThrow(
      '1 credential, read or save failure(s) (2026-11 save code 22P02)',
    )
  })

  it('keeps a run that saved at least one enterprise, and a run with nothing to read', () => {
    const partial = result({ enterprisesRun: 1, enterprisesErrored: 1 })
    expect(failIfNothingRead(partial)).toBe(partial)
    const none = result({})
    expect(failIfNothingRead(none)).toBe(none)
  })
})

describe('failureClass', () => {
  const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const githubError = (detail: string) => Object.assign(new Error('Bad Gateway'), { data: { detail } })
  const withCode = (code: unknown, fields: Record<string, unknown> = {}) =>
    Object.assign(new Error('Failed query: INSERT INTO copilot_pool_bill ... params: acme,12.5,{"items":[]}'), {
      cause: Object.assign(new Error('invalid input syntax for type integer: "12.5"'), { code, ...fields }),
    })
  const named = (name: string) => Object.assign(new Error('x'), { name })
  const zodAt = (path: unknown[]) => Object.assign(new Error('x'), { name: 'ZodError', issues: [{ path }] })

  it('names the HTTP status from the upstream error detail only, three digits exactly', () => {
    expect(failureClass(githubError('enterprises/{ent}/settings/billing/usage returned HTTP 403 :: forbidden'))).toBe('HTTP 403')
    expect(failureClass(githubError('enterprises/{ent}/settings/billing/usage returned HTTP 4030'))).toBe('Error')
    expect(failureClass(new Error('upstream returned HTTP 403'))).toBe('Error')
    expect(failureClass(withCode('22P02', { params: 'returned HTTP 403' }))).toBe('code 22P02')
  })

  it('names the first schema issue path of a ZodError', () => {
    const schema = z.object({ usageItems: z.array(z.object({ quantity: z.number() })) })
    const parsed = schema.safeParse({ usageItems: [{ quantity: 1 }, { quantity: 'x' }] })
    expect(parsed.success).toBe(false)
    expect(failureClass(parsed.error)).toBe('ZodError usageItems.1.quantity')
    expect(failureClass(new ZodError([]))).toBe('ZodError (root)')
  })

  it('keeps only integer or identifier zod path segments', () => {
    expect(failureClass(zodAt(['usageItems', 0, '_x', 'netAmount']))).toBe('ZodError usageItems.0._x.netAmount')
    expect(failureClass(zodAt(['1abc', 'a-b', 'a b', 1.5, 'x'.repeat(42), 'x'.repeat(41)]))).toBe(`ZodError ?.?.?.?.?.${'x'.repeat(41)}`)
    expect(failureClass(zodAt([TOKEN, `x${TOKEN}`, 'GHP_x', 'bearer', 'xBearerY']))).toBe('ZodError ?.?.?.?.?')
  })

  it('names the upper-case driver code found down the cause chain, and only that shape', () => {
    for (const code of ['23505', '22P02', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT']) expect(failureClass(withCode(code))).toBe(`code ${code}`)
    for (const code of ['econnreset', 'E', 'X'.repeat(41), 'ERR-X', 'ERR X', 'X_GHP_ABC', 'BEARER', 42]) {
      expect(failureClass(withCode(code)), String(code)).toBe('Error')
    }
  })

  it('adds the database object to a driver code: constraint, else table, else column', () => {
    expect(failureClass(withCode('23505', { constraint_name: 'copilot_pool_bill_month_org_uidx', table_name: 'copilot_pool_bill' }))).toBe(
      'code 23505 copilot_pool_bill_month_org_uidx',
    )
    expect(failureClass(withCode('22P02', { table_name: 'copilot_pool_bill', column_name: 'seats' }))).toBe('code 22P02 copilot_pool_bill')
    expect(failureClass(withCode('23502', { column_name: 'seats' }))).toBe('code 23502 seats')
    expect(failureClass(withCode('23505', { constraint_name: 'has space', table_name: 'copilot_pool_bill' }))).toBe('code 23505 copilot_pool_bill')
    expect(failureClass(withCode('23505', { constraint_name: `x_${TOKEN}`, table_name: '1bad' }))).toBe('code 23505')
  })

  it('falls back to a class-shaped error name, then to unknown', () => {
    expect(failureClass(new CopilotOverageConservationError('allocated 1c != overage net 2c'))).toBe('CopilotOverageConservationError')
    expect(failureClass(new TypeError('x'))).toBe('TypeError')
    expect(failureClass(named('Error2'))).toBe('Error2')
    expect(failureClass(named(`E${'x'.repeat(63)}`))).toBe(`E${'x'.repeat(63)}`)
    for (const name of ['typeError', 'My-Error', 'My_Error', 'My Error', `E${'x'.repeat(64)}`, 'BearerError', TOKEN]) {
      expect(failureClass(named(name)), name).toBe('unknown')
    }
    expect(failureClass('a bare string')).toBe('unknown')
    expect(failureClass(null)).toBe('unknown')
  })

  it('never throws, even on a throwing getter or a hostile proxy', () => {
    const throwing = (key: string) =>
      Object.defineProperty(new Error('x'), key, {
        get() {
          throw new Error(TOKEN)
        },
      })
    for (const key of ['data', 'name', 'issues', 'code', 'cause']) expect(() => failureClass(throwing(key)), key).not.toThrow()
    expect(failureClass(throwing('data'))).toBe('unknown')
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error(TOKEN)
        },
        has() {
          throw new Error(TOKEN)
        },
      },
    )
    expect(failureClass(proxy)).toBe('unknown')
  })

  it('never carries message text, SQL, parameters or a token-like value', () => {
    const hostile = [
      new Error(`read failed with Authorization: Bearer ${TOKEN}`),
      named(TOKEN),
      Object.assign(new Error('x'), { code: TOKEN }),
      named('Error with spaces and a ghp_ token'),
      zodAt(['usageItems', TOKEN, 'has spaces']),
      withCode('22P02'),
      withCode('23505', { constraint_name: `.${TOKEN}` }),
    ]
    for (const err of hostile) {
      const cls = failureClass(err)
      expect(cls).not.toMatch(/ghp_|Bearer|Failed query|INSERT|params|12\.5|spaces/i)
    }
  })
})

describe('the warning a failed billing read logs', () => {
  const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const dialect = new PgDialect()
  const db = {
    execute: async (q: Parameters<PgDialect['sqlToQuery']>[0]) =>
      dialect.sqlToQuery(q).sql.includes('reconciliation_mode')
        ? [{ id: '9a1e0000-0000-4000-8000-0000000000e1', external_id: 'acme', github_app_id: null }]
        : [],
  } as unknown as Parameters<typeof runCopilotPoolBill>[0]
  const failing: BillingReportClient = {
    getEnterpriseBillingUsage: async (_year: number, month: number) => {
      if (month === 5) throw Object.assign(new TypeError(`fetch failed ${TOKEN}`), { cause: { code: 'ECONNRESET', message: `socket ${TOKEN}` } })
      throw Object.assign(new Error(`Bad Gateway ${TOKEN}`), { data: { detail: `enterprises/acme/settings/billing/usage returned HTTP 401 :: Bearer ${TOKEN} rejected` } })
    },
  }

  it('names the allowlisted class only, never the error text, so a token in it never reaches the log', async () => {
    const warn = vi.spyOn(consola, 'warn').mockImplementation(() => {})
    try {
      const res = await runCopilotPoolBill(db, { now: new Date('2026-06-15T00:00:00Z'), explicitMonths: ['2026-05-01', '2026-06-01'], clientOverride: failing })
      expect(res.failureReasons).toBe('2026-05 read code ECONNRESET; 2026-06 read HTTP 401')
      const logged = warn.mock.calls.map((args) => args.map(String).join(' '))
      expect(logged).toEqual([
        '[copilot-pool-bill] acme billing report 2026-05-01 failed: code ECONNRESET',
        '[copilot-pool-bill] acme billing report 2026-06-01 failed: HTTP 401',
      ])
      for (const line of logged) expect(line).not.toMatch(/ghp_|Bearer|fetch failed|Bad Gateway|socket/)
    } finally {
      warn.mockRestore()
    }
  })
})
