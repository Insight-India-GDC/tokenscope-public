// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { createGithubAdapterWithClient } from '../../../server/reconciliation/adapters/github'
import { runReconcileEngine } from '../../../server/reconciliation/engine'
import type { UserDailyCredits } from '../../../server/reconciliation/adapters/github-client'
import type { ResolvedCredential } from '../../../server/reconciliation/credentials'

let t: TestDb
let teammateId = ''
const ENT = 'acme-partner-demo'
const RESOLVED_LOGIN = 'octocat'
const UNMATCHED_LOGIN = 'ghost-seat'

const appCredential: ResolvedCredential = {
  secretName: 'partner-demo',
  value: 'unused-in-stub',
  level: 'enterprise',
  kind: 'github-app',
  appId: '1234567',
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac-gha', 'APAC')`
  const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-gha'`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
    VALUES (gen_random_uuid(), ${region!.id}, 'apac.gha', 'gha-bu', 'GHA BU', 'bu')`
  const [org] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'gha-bu'`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
    VALUES (gen_random_uuid(), 'oid-gha', 'veli@example.com', ${region!.id}, ${org!.id})`
  const [tm] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-gha'`
  teammateId = tm!.id

  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, billing, credential_secret_name, github_app_id)
    VALUES ('github', ${ENT}, 'Acme Partner Demo', 'reconciled', 'tracked', 'partner-demo', '1234567')`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM teammate_identity_map WHERE system = 'github'`
})

async function linkLogin(login: string): Promise<void> {
  await t.client`
    INSERT INTO teammate_identity_map
      (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, sso_email, source)
    VALUES
      (${teammateId}, 'github', ${login}, 'username', ${login}, ${ENT}, 'veli@example.com', 'directory-sync')`
}

function row(login: string, credits: number): UserDailyCredits {
  return { login, credits, raw: { user_login: login, ai_credits_used: credits } }
}

describe('GithubAdapter.pull (App mode, metrics DB path)', () => {
  it('reads users-1-day, resolves login → teammate, emits one $0.01/credit line per (teammate, day)', async () => {
    await linkLogin(RESOLVED_LOGIN)
    const getUserDailyCredits = vi.fn(async (_day: string) => [
      row(RESOLVED_LOGIN, 562.57),
      row(UNMATCHED_LOGIN, 10),
      row('zerocredits', 0),
    ])
    const adapter = createGithubAdapterWithClient(t.db, { externalRef: ENT, credential: appCredential }, { getUserDailyCredits })

    const lines = await adapter.pull({ startDate: '2026-06-29', endDate: '2026-06-29' })

    expect(lines).toHaveLength(1)
    expect(lines[0]!.subject).toEqual({ kind: 'teammate', teammateId })
    expect(lines[0]!.category).toBe('copilot_interactive')
    expect(lines[0]!.unit).toEqual({ quantity: 562.57, unitType: 'ai-credits' })
    expect(lines[0]!.amountUsd).toBe('5.625700')
    expect(lines[0]!.rateUsdPerUnit).toBe('0.01000000')
    expect(lines[0]!.facets).toEqual({ gross: 562.57, discount: 0, net: 562.57 })
    expect(lines[0]!.spendClass).toBe('indicative')
    expect(lines[0]!.indicativeReason).toBe('chargeback-exempt')
    expect(lines[0]!.licenseOrg).toBeNull()

    expect(getUserDailyCredits).toHaveBeenCalledTimes(1)
    expect(getUserDailyCredits).toHaveBeenCalledWith('2026-06-29')
  })

  it('emits nothing when no report login resolves to a teammate (all carry forward)', async () => {
    const getUserDailyCredits = vi.fn(async () => [row(RESOLVED_LOGIN, 50)])
    const adapter = createGithubAdapterWithClient(t.db, { externalRef: ENT, credential: appCredential }, { getUserDailyCredits })
    const lines = await adapter.pull({ startDate: '2026-06-29', endDate: '2026-06-29' })
    expect(lines).toEqual([])
  })

  it('isolates a per-day report failure rather than starving the window', async () => {
    await linkLogin(RESOLVED_LOGIN)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const getUserDailyCredits = vi.fn(async (day: string) => {
      if (day === '2026-06-08') throw new Error('boom')
      return [row(RESOLVED_LOGIN, 100)]
    })
    const adapter = createGithubAdapterWithClient(t.db, { externalRef: ENT, credential: appCredential }, { getUserDailyCredits })
    const lines = await adapter.pull({ startDate: '2026-06-07', endDate: '2026-06-08' })
    expect(lines).toHaveLength(1)
    expect(lines[0]!.periodDate).toBe('2026-06-07')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('GithubAdapter.pullWithAssertions (App): which logins a report asserts (copilot-day-correction.md)', () => {
  const DAY = '2026-06-29'
  const report = (rows: UserDailyCredits[], complete = true) => ({
    getUserDailyCredits: vi.fn(async () => rows),
    getUserDailyReport: vi.fn(async () => ({ rows, complete })),
  })
  const pull = (client: ReturnType<typeof report>) =>
    createGithubAdapterWithClient(t.db, { externalRef: ENT, credential: appCredential }, client).pullWithAssertions!({ startDate: DAY, endDate: DAY })
  const assertedOn = (r: Awaited<ReturnType<typeof pull>>) => [...(r.assertions.asserted.get(DAY) ?? [])].sort()

  it('7. an unreadable report asserts nobody for the day and is counted', async () => {
    await linkLogin(RESOLVED_LOGIN)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = await pull(report([row(RESOLVED_LOGIN, 5)], false))
    expect(assertedOn(r)).toEqual([])
    expect(r.assertions.failed).toBe(1)
    expect(r.lines).toHaveLength(1)
    warn.mockRestore()
  })

  it('7. a record without a usable ai_credits_used leaves only that login unasserted', async () => {
    await linkLogin(RESOLVED_LOGIN)
    await linkLogin('second-login')
    const r = await pull(report([row(RESOLVED_LOGIN, 5), { login: 'second-login', credits: Number.NaN, raw: { user_login: 'second-login' } }]))
    expect(assertedOn(r)).toEqual([RESOLVED_LOGIN])
    expect(r.assertions.failed).toBe(1)
    expect([...(r.assertions.heldTeammates?.get(DAY) ?? [])]).toEqual([teammateId])
  })

  it('8. a login listed with 0 credits is asserted with no line; a login absent from the report is not asserted', async () => {
    await linkLogin(RESOLVED_LOGIN)
    await linkLogin('absent-login')
    const r = await pull(report([row(RESOLVED_LOGIN, 0)]))
    expect(assertedOn(r)).toEqual([RESOLVED_LOGIN])
    expect(r.lines).toEqual([])
  })

  it('an entirely empty report still counts the stored groups it leaves alone', async () => {
    await t.client`DELETE FROM reconciliation_record`
    await linkLogin(RESOLVED_LOGIN)
    const first = await pull(report([row(RESOLVED_LOGIN, 500)]))
    await runReconcileEngine(t.db, first.lines, { assertions: first.assertions })
    const empty = await pull(report([]))
    const r = await runReconcileEngine(t.db, empty.lines, { assertions: empty.assertions })
    expect(r.held).toBe(1)
    expect(r.superseded).toBe(0)
    await t.client`DELETE FROM reconciliation_record`
  })

  it('8. through the engine: a person missing from the later report keeps their row; one listed with 0 credits has it retired', async () => {
    await t.client`DELETE FROM reconciliation_record`
    await linkLogin(RESOLVED_LOGIN)
    const live = async () =>
      (await t.client<{ usd: string }[]>`
        SELECT actual_usd::text AS usd FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid AND status = 'proposed'`).map((x) => Number(x.usd))
    const first = await pull(report([row(RESOLVED_LOGIN, 500)]))
    await runReconcileEngine(t.db, first.lines, { assertions: first.assertions })
    expect(await live()).toEqual([5])

    const absent = await pull(report([]))
    await runReconcileEngine(t.db, absent.lines, { assertions: absent.assertions })
    expect(await live()).toEqual([5])

    const zero = await pull(report([row(RESOLVED_LOGIN, 0)]))
    const r = await runReconcileEngine(t.db, zero.lines, { assertions: zero.assertions })
    expect(r.superseded).toBe(1)
    expect(await live()).toEqual([])
    await t.client`DELETE FROM reconciliation_record`
  })
})
