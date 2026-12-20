// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createError } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { createGithubAdapterWithClient } from '../../../server/reconciliation/adapters/github'
import { runReconcileEngine } from '../../../server/reconciliation/engine'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { runProviderTransform } from '../../../server/workers/provider-transform'
import { sourceForGithubEnterprise } from '../../../server/workers/provider-transform-github'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'
import type { GithubUsageItem, UserDailyCredits } from '../../../server/reconciliation/adapters/github-client'
import type { ResolvedCredential } from '../../../server/reconciliation/credentials'

let t: TestDb
let a = ''
let b = ''
let regionId = ''
let orgUnitId = ''
let projectId = ''
const ENT = 'ent-billing'
const NOW = new Date('2026-06-10T12:00:00.000Z')
const DAY = '2026-06-08'
const DAY2 = '2026-06-09'
const WINDOW = { startDate: '2026-06-01', endDate: '2026-06-30' }
const U1 = '9a1e0000-0000-4000-8000-0000000000a1'
const U2 = '9a1e0000-0000-4000-8000-0000000000b2'

const credential: ResolvedCredential = { secretName: 'bill', value: 'unused', level: 'enterprise', kind: 'github-app', appId: '1234567' }

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac-bill', 'APAC')`
  const [region] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'apac-bill'`
  regionId = region!.id
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (gen_random_uuid(), ${regionId}, 'apac.bill', 'bill-bu', 'BILL BU', 'bu', true)`
  const [org] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'bill-bu'`
  orgUnitId = org!.id
  for (const [id, oid] of [[U1, 'oid-bill-a'], [U2, 'oid-bill-b']] as const) {
    await t.client`
      INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES (${id}::uuid, ${oid}, ${`${oid}@example.com`}, ${regionId}, ${orgUnitId})`
  }
  a = U1
  b = U2
  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, billing, credential_secret_name, github_app_id)
    VALUES ('github', ${ENT}, 'Billing Ent', 'reconciled', 'tracked', 'bill', '1234567')`
  const [ent] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id = ${ENT}`
  await t.client`
    INSERT INTO provider_org (provider, external_org_id, display_name, region_id, provider_enterprise_id)
    VALUES ('github', 'org-bill', 'Org Bill', ${regionId}, ${ent!.id}::uuid)`
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('P-BILL', 'p-bill', 'Bill Proj', 'billable', ${regionId}, ${orgUnitId}) RETURNING id::text AS id`
  projectId = p!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM unaccounted_usage_model`
  await t.client`DELETE FROM unaccounted_usage`
  await t.client`DELETE FROM reconciliation_record`
  await t.client`DELETE FROM teammate_identity_map WHERE system = 'github'`
  await t.client`DELETE FROM reporting_snapshot WHERE period_month = '2026-06-01'::date`
  for (const [id, login] of [[a, 'login-a'], [b, 'login-b']] as const) {
    await t.client`
      INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, sso_email, source)
      VALUES (${id}::uuid, 'github', ${login}, 'username', ${login}, ${ENT}, ${`${login}@example.com`}, 'directory-sync')`
  }
})

function item(model: string, credits: number, over: Partial<GithubUsageItem> = {}): GithubUsageItem {
  return {
    product: 'Copilot', sku: 'Copilot AI Credits', model, unitType: 'ai-credits', pricePerUnit: 0.01,
    grossQuantity: credits, grossAmount: credits / 100, discountQuantity: credits, discountAmount: credits / 100,
    netQuantity: 0, netAmount: 0, ...over,
  } as GithubUsageItem
}
const REVIEW = (credits: number) => item('Code Review model', credits)
const CHAT = (credits: number) => item('Claude Sonnet 5.5', credits)
const AGENT = (credits: number) => item('GPT-6.1 Terra', credits, { sku: 'Copilot coding agent' })

function metricsRow(login: string, credits: number): UserDailyCredits {
  return { login, credits, raw: { user_login: login, ai_credits_used: credits, used_cli: true, totals_by_cli: { token_usage: { prompt_tokens_sum: 5, output_tokens_sum: 5 } } } }
}

interface StubOpts {
  metrics?: UserDailyCredits[]
  billing?: Record<string, GithubUsageItem[] | Error>
  seats?: string[]
  enterprise?: GithubUsageItem[]
  complete?: boolean
}
function stub(o: StubOpts) {
  const billing = o.billing ?? {}
  const getUserDayBilling = vi.fn(async (login: string) => {
    const r = billing[login]
    if (r instanceof Error) throw r
    return { usageItems: r ?? [], complete: true }
  })
  return {
    getUserDailyCredits: vi.fn(async () => o.metrics ?? []),
    getUserDailyReport: vi.fn(async () => ({ rows: o.metrics ?? [], complete: o.complete ?? true })),
    getUserDayBilling,
    getEnterpriseDayBilling: vi.fn(async () => ({
      usageItems: o.enterprise ?? Object.values(billing).flatMap((v) => (v instanceof Error ? [] : v)),
      complete: true,
    })),
    listOrgCopilotSeatsWithDiagnostics: vi.fn(async () => ({
      seats: (o.seats ?? []).map((login) => ({ login, org: 'org-bill' })),
      installed: true, pagesCapped: false, shortPageBreak: true, rosterIncomplete: false,
    })),
  }
}

async function run(client: ReturnType<typeof stub>, startDate = DAY, endDate = DAY, billingOpts?: { concurrency?: number; budgetMs?: number; clock?: () => number }, engineRunId?: string) {
  const adapter = createGithubAdapterWithClient(t.db, { externalRef: ENT, credential }, client, billingOpts)
  const pulled = await adapter.pullWithAssertions!({ startDate, endDate, now: NOW })
  const result = await runReconcileEngine(t.db, pulled.lines, { now: NOW, assertions: pulled.assertions, runId: engineRunId })
  return { pulled, result }
}

async function ledger(teammateId: string, day = DAY) {
  return t.client<{ category: string; usd: string; status: string }[]>`
    SELECT category, actual_usd::text AS usd, status FROM reconciliation_record
     WHERE provider = 'github' AND teammate_id = ${teammateId}::uuid AND period_date = ${day}::date ORDER BY category, status`
}
const liveOf = async (teammateId: string, day = DAY) =>
  (await ledger(teammateId, day)).filter((r) => r.status !== 'superseded').map((r) => [r.category, Number(r.usd)] as const)

async function seedOneLine(teammateId: string, usd: string, status: 'proposed' | 'applied', login = 'login-a', day = DAY) {
  await t.client`
    INSERT INTO reconciliation_record (provider, enterprise_ref, license_org, period_date, category, scope, teammate_id, region_id, org_unit_id,
      actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, indicative_reason, disposition, status, surfaces, raw)
    VALUES ('github', ${ENT}, NULL, ${day}::date, 'copilot_interactive', 'teammate', ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
      ${Number(usd) * 100}, 'ai-credits', ${usd}::numeric, 0, 0, 'indicative', 'copilot-pre-billing', 'untagged', ${status}, ARRAY['interactive'],
      ${JSON.stringify({ login, periodDate: day, credits: Number(usd) * 100, record: { user_login: login } })}::jsonb)`
}

describe('GitHub App billing: money by surface', () => {
  it('a split day sums to the day: the lines equal the metrics credits at $0.01 and nothing is unresolved', async () => {
    const client = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } })
    const { pulled } = await run(client)
    expect(await liveOf(a)).toEqual([['copilot_code_review', 0.9], ['copilot_interactive', 0.1]])
    expect((await liveOf(a)).reduce((n, [, usd]) => n + usd, 0)).toBeCloseTo(100 * 0.01, 6)
    expect(pulled.billing!.unresolved).toEqual([])
    const [v] = await t.client<{ usd: string }[]>`SELECT SUM(usage_usd)::text AS usd FROM v_teammate_usage_daily WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date`
    expect(Number(v!.usd)).toBeCloseTo(1, 6)
  })

  it('a re-pull of a day stored as one line, proposed or applied, leaves no double count', async () => {
    for (const status of ['proposed', 'applied'] as const) {
      await t.client`DELETE FROM reconciliation_record`
      await seedOneLine(a, '1.00', status)
      await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
      const rows = await ledger(a)
      expect(rows.filter((r) => r.status === 'applied')).toEqual([])
      expect(await liveOf(a)).toEqual([['copilot_code_review', 0.9], ['copilot_interactive', 0.1]])
      const [v] = await t.client<{ usd: string }[]>`SELECT SUM(usage_usd)::text AS usd FROM v_teammate_usage_daily WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date`
      expect(Number(v!.usd)).toBeCloseTo(1, 6)
    }
  })

  it('a stored one-line day whose split has no CLI / IDE line is retired whole, proposed or applied', async () => {
    for (const status of ['proposed', 'applied'] as const) {
      await t.client`DELETE FROM reconciliation_record`
      await seedOneLine(a, '1.00', status)
      await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [REVIEW(100)] } }))
      expect(await liveOf(a)).toEqual([['copilot_code_review', 1]])
    }
  })

  it('a timeout or a 403 after a split keeps the split; a day with no split falls back to the metrics line', async () => {
    const first = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } })
    await run(first)
    const before = await ledger(a)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const timeout = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': new Error('timeout') } })
    const r1 = await run(timeout)
    expect(await ledger(a)).toEqual(before)
    expect(r1.pulled.assertions.failed).toBe(1)

    const denied = stub({
      metrics: [metricsRow('login-a', 100)],
      billing: { 'login-a': createError({ statusCode: 403, statusMessage: 'Forbidden' }) },
    })
    const r2 = await run(denied, DAY, DAY2)
    expect(await ledger(a)).toEqual(before)
    expect(r2.pulled.billing!.permissionDenied).toBe(true)
    expect(await liveOf(a, DAY2)).toEqual([['copilot_interactive', 1]])
    expect(warn.mock.calls.some((c) => String(c[0]).includes('enterprise_billing: read'))).toBe(true)
    warn.mockRestore()
  })

  it('an empty billing answer against metrics credits is held: a stored split stays, and with none stored the metrics line stands', async () => {
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    const before = await ledger(a)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const empty = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [] } })
    const held = await run(empty)
    expect(await ledger(a)).toEqual(before)
    expect(held.pulled.billing!.heldPersonDays).toBe(1)
    expect(held.pulled.billing!.reasons['billing-empty']).toBe(1)

    const fresh = await run(empty, DAY2, DAY2)
    expect(await liveOf(a, DAY2)).toEqual([['copilot_interactive', 1]])
    expect(fresh.pulled.billing!.fallbackPersonDays).toBe(1)

    const lagging = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(50)] } })
    const disagree = await run(lagging)
    expect(await ledger(a)).toEqual(before)
    expect(disagree.pulled.billing!.reasons['disagrees']).toBe(1)
    warn.mockRestore()
  })

  it('a code-review-only person absent from the metrics report is billed, and a remainder no one explains is reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = stub({
      metrics: [metricsRow('login-a', 100)],
      billing: { 'login-a': [CHAT(100)], 'login-b': [REVIEW(40)] },
      seats: ['login-a', 'login-b'],
      enterprise: [CHAT(100), REVIEW(40), REVIEW(25)],
    })
    const { pulled } = await run(client)
    expect(await liveOf(b)).toEqual([['copilot_code_review', 0.4]])
    expect(await liveOf(a)).toEqual([['copilot_interactive', 1]])
    expect(client.getUserDayBilling).toHaveBeenCalledWith('login-b', expect.anything())
    expect(pulled.billing!.unresolved).toHaveLength(1)
    expect(pulled.billing!.unresolved[0]).toMatchObject({ day: DAY })
    expect(pulled.billing!.unresolved[0]!.credits).toBeCloseTo(25, 6)
    warn.mockRestore()
  })

  it('a person with no listed seat is not called when the enterprise day is explained by the people already read', async () => {
    const client = stub({
      metrics: [metricsRow('login-a', 100)],
      billing: { 'login-a': [CHAT(100)], 'login-b': [] },
      seats: ['login-a', 'login-b'],
    })
    await run(client)
    expect(client.getUserDayBilling).toHaveBeenCalledTimes(1)
  })

  it('the person\'s tag, dismissal and project carry to every new surface row, the coding agent included', async () => {
    for (const mode of ['tag', 'dismissed'] as const) {
      await t.client`DELETE FROM unaccounted_usage`
      await t.client`DELETE FROM reconciliation_record`
      await seedOneLine(a, '1.00', 'proposed')
      await t.client`
        INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, project_id, project_basis, activity, tagged_at, dismissed_at, dismissed_cost_usd, pre_surface_split, computed_at)
        VALUES (${a}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${DAY}::date, 'copilot-cli', 'interactive', 1, 0, 'api-reconciled',
                ${mode === 'tag' ? projectId : null}::uuid, ${mode === 'tag' ? 'person-tag' : null}, ${mode === 'tag' ? 'build' : null},
                ${mode === 'tag' ? new Date().toISOString() : null}::timestamptz,
                ${mode === 'dismissed' ? new Date().toISOString() : null}::timestamptz, ${mode === 'dismissed' ? 1 : null}::numeric, false, now())`
      await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(60), AGENT(30)] } }))
      await reconcileUnaccountedUsage(t.db, WINDOW)
      const rows = await t.client<{ tool: string; surface: string; project_id: string | null; activity: string | null; dismissed_at: string | null }[]>`
        SELECT tool, surface, project_id::text AS project_id, activity, dismissed_at::text AS dismissed_at FROM unaccounted_usage
         WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date ORDER BY tool, surface`
      expect(rows.map((r) => `${r.tool}/${r.surface}`)).toEqual(['copilot-agent/coding-agent', 'copilot-cli/code-review', 'copilot-cli/interactive'])
      for (const r of rows) {
        if (mode === 'tag') expect(r).toMatchObject({ project_id: projectId, activity: 'build' })
        else expect(r.dismissed_at).not.toBeNull()
      }
    }
  })

  it('a closed month is not re-split: billing is not read and the stored one-line day stays', async () => {
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, basis, snapshot_version, units_recorded)
      VALUES ('2026-06-01'::date, now(), 'project-homed', 2, false)`
    await seedOneLine(a, '1.00', 'applied')
    const client = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } })
    await run(client)
    expect(client.getUserDayBilling).not.toHaveBeenCalled()
    const rows = await ledger(a)
    expect(rows.filter((r) => r.category !== 'copilot_interactive')).toEqual([])
    expect(rows).toContainEqual({ category: 'copilot_interactive', usd: '1.000000', status: 'applied' })
  })

  it('billing calls run at most the set number at once, and a spent budget leaves the rest for the next run with a stored split intact', async () => {
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    const before = await ledger(a)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const spent = stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(100)] } })
    const r = await run(spent, DAY, DAY, { budgetMs: 0 })
    expect(spent.getUserDayBilling).not.toHaveBeenCalled()
    expect(r.pulled.billing!.deferredCalls).toBe(1)
    expect(await ledger(a)).toEqual(before)

    let inFlight = 0
    let peak = 0
    const many = stub({ metrics: [metricsRow('login-a', 1), metricsRow('login-b', 1)], billing: {} })
    many.getUserDayBilling.mockImplementation(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 20))
      inFlight -= 1
      return { usageItems: [CHAT(1)], complete: true }
    })
    await run(many, DAY2, DAY2, { concurrency: 1 })
    expect(many.getUserDayBilling).toHaveBeenCalledTimes(2)
    expect(peak).toBe(1)
    warn.mockRestore()
  })
})

describe('GitHub App billing: review fixes', () => {
  const asApplied = () => t.client`UPDATE reconciliation_record SET status = 'applied' WHERE provider = 'github' AND status = 'proposed'`

  it('a corrected re-pull of an applied split replaces it whole: a removed surface does not stay live', async () => {
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    await asApplied()
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(100)] } }))
    expect(await liveOf(a)).toEqual([['copilot_interactive', 1]])
    expect((await ledger(a)).filter((r) => r.status === 'applied')).toEqual([])
  })

  it('an older pull cannot retire a newer applied row', async () => {
    const [older] = await t.client<{ id: string }[]>`INSERT INTO worker_run (worker_name, started_at, status) VALUES ('t', '2026-06-10T10:00:00Z', 'success') RETURNING id::text AS id`
    const [newer] = await t.client<{ id: string }[]>`INSERT INTO worker_run (worker_name, started_at, status) VALUES ('t', '2026-06-10T11:00:00Z', 'success') RETURNING id::text AS id`
    await seedOneLine(a, '1.00', 'applied')
    await t.client`UPDATE reconciliation_record SET run_id = ${newer!.id}::uuid`
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }), DAY, DAY, undefined, older!.id)
    expect(await ledger(a)).toEqual([{ category: 'copilot_interactive', usd: '1.000000', status: 'applied' }])
  })

  it('an incomplete metrics report holds a stored split even for a person it lists', async () => {
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    const before = await ledger(a)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(50)] }, complete: false }))
    expect(await ledger(a)).toEqual(before)
    expect(r.pulled.billing!.reasons['metrics-unreadable']).toBe(1)
    warn.mockRestore()
  })

  it('an empty billing answer against a fraction of a credit of metrics is still held', async () => {
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    const before = await ledger(a)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await run(stub({ metrics: [metricsRow('login-a', 0.5)], billing: { 'login-a': [] } }))
    expect(await ledger(a)).toEqual(before)
    warn.mockRestore()
  })

  it('a code-review-only person under one credit is billed, or the exact remainder is reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const billed = await run(stub({
      metrics: [metricsRow('login-a', 100)],
      billing: { 'login-a': [CHAT(100)], 'login-b': [REVIEW(0.5)] },
      seats: ['login-a', 'login-b'],
      enterprise: [CHAT(100), REVIEW(0.5)],
    }))
    expect(await liveOf(b)).toEqual([['copilot_code_review', 0.005]])
    expect(billed.pulled.billing!.unresolved).toEqual([])
    await t.client`DELETE FROM reconciliation_record`
    const unseen = await run(stub({
      metrics: [metricsRow('login-a', 100)],
      billing: { 'login-a': [CHAT(100)] },
      seats: ['login-a'],
      enterprise: [CHAT(100), REVIEW(0.5)],
    }))
    expect(unseen.pulled.billing!.unresolved).toHaveLength(1)
    expect(unseen.pulled.billing!.unresolved[0]!.credits).toBeCloseTo(0.5, 6)
    warn.mockRestore()
  })

  it('held person-days do not starve the roster: stage one stops at its share of the budget', async () => {
    let clock = 0
    const client = stub({
      metrics: [metricsRow('login-a', 100), metricsRow('login-b', 100)],
      billing: { 'login-a': [CHAT(100)], 'login-b': [CHAT(100)], 'login-c': [REVIEW(5)] },
      seats: ['login-a', 'login-b', 'login-c'],
      enterprise: [CHAT(200), REVIEW(5)],
    })
    const inner = client.getUserDayBilling.getMockImplementation()!
    client.getUserDayBilling.mockImplementation(async (login: string) => {
      clock += 300
      return inner(login)
    })
    await t.client`INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES ('9a1e0000-0000-4000-8000-0000000000c3'::uuid, 'oid-bill-c', 'oid-bill-c@example.com', ${regionId}, ${orgUnitId})`
    await t.client`
      INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, github_login, enterprise_slug, sso_email, source)
      VALUES ('9a1e0000-0000-4000-8000-0000000000c3'::uuid, 'github', 'login-c', 'username', 'login-c', ${ENT}, 'c@example.com', 'directory-sync')`
    await run(client, DAY, DAY2, { concurrency: 1, budgetMs: 1000, clock: () => clock })
    const called = client.getUserDayBilling.mock.calls.map((c) => c[0])
    expect(called).toContain('login-c')
    expect(called.filter((l) => l !== 'login-c').length).toBeLessThan(4)
    await t.client`DELETE FROM teammate_identity_map WHERE teammate_id = '9a1e0000-0000-4000-8000-0000000000c3'::uuid`
    await t.client`DELETE FROM reconciliation_record WHERE teammate_id = '9a1e0000-0000-4000-8000-0000000000c3'::uuid`
    await t.client`DELETE FROM teammate WHERE id = '9a1e0000-0000-4000-8000-0000000000c3'::uuid`
  })

  it('a month that closes after the pull and before the write is not re-split', async () => {
    await seedOneLine(a, '1.00', 'proposed')
    const adapter = createGithubAdapterWithClient(t.db, { externalRef: ENT, credential }, stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(10), REVIEW(90)] } }))
    const pulled = await adapter.pullWithAssertions!({ startDate: DAY, endDate: DAY, now: NOW })
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, basis, snapshot_version, units_recorded)
      VALUES ('2026-06-01'::date, now(), 'project-homed', 2, false)`
    const r = await runReconcileEngine(t.db, pulled.lines, { now: NOW, assertions: pulled.assertions })
    expect(r.held).toBeGreaterThan(0)
    expect(await ledger(a)).toEqual([{ category: 'copilot_interactive', usd: '1.000000', status: 'proposed' }])
  })

  it('a stored one-line day is kept when billing fails or disagrees, and refreshed from metrics only when billing cannot be read at all', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await seedOneLine(a, '0.50', 'proposed')
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': new Error('timeout') } }))
    expect(await liveOf(a)).toEqual([['copilot_interactive', 0.5]])
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': [CHAT(50)] } }))
    expect(await liveOf(a)).toEqual([['copilot_interactive', 0.5]])
    await run(stub({ metrics: [metricsRow('login-a', 100)], billing: { 'login-a': createError({ statusCode: 403 }) } }))
    expect(await liveOf(a)).toEqual([['copilot_interactive', 1]])
    warn.mockRestore()
  })
})

describe('GitHub App billing: money by model', () => {
  const tokens = { tokenInput: 1000, tokenOutput: 200, tokenCacheRead: 5000, tokenCacheWrite: 7, tokenImageInput: 10, tokenImageOutput: 3 }
  const withTokens = (i: GithubUsageItem) => ({ ...i, ...tokens }) as GithubUsageItem
  const record = (login: string, credits: number) => ({
    ...metricsRow(login, credits),
    raw: {
      user_login: login, ai_credits_used: credits, used_cli: true,
      totals_by_model_feature: [{ model: 'gpt-5', feature: 'chat', user_initiated_interaction_count: 4 }],
      totals_by_cli: { token_usage: { prompt_tokens_sum: 5, output_tokens_sum: 5 } },
    },
  })
  const factRows = () =>
    t.client<{ tool: string; model: string | null; cost_type: string | null; usd: string | null; requests: string | null; input: string | null; output: string | null; cache_read: string | null; cache_write: string | null; cw: string | null }[]>`
      SELECT tool, model, cost_type, cost_usd::text AS usd, requests::text AS requests, input_tokens::text AS input, output_tokens::text AS output,
             cache_read_tokens::text AS cache_read, cache_creation_tokens::text AS cache_write, context_window AS cw
        FROM provider_usage_fact WHERE provider = 'github' AND teammate_id = ${a}::uuid
       ORDER BY tool, COALESCE(model, ''), COALESCE(cost_type, '')`
  async function pipeline(items: GithubUsageItem[], metrics = record('login-a', 100)) {
    await t.client`DELETE FROM provider_usage_fact`
    await run(stub({ metrics: [metrics], billing: { 'login-a': items } }))
    await runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY, source: sourceForGithubEnterprise(ENT) })
    await reconcileUnaccountedUsage(t.db, WINDOW)
  }
  const children = () =>
    t.client<{ surface: string; model: string; usd: string }[]>`
      SELECT u.surface, m.model, m.cost_usd::text AS usd FROM unaccounted_usage_model m
        JOIN unaccounted_usage u ON u.id = m.unaccounted_usage_id
       WHERE u.teammate_id = ${a}::uuid AND u.day = ${DAY}::date ORDER BY u.surface, m.model`

  it('a billed person-day is written as per-model money per surface, and the money adds to the ledger exactly', async () => {
    await pipeline([withTokens(CHAT(10)), withTokens(REVIEW(90))])
    const rows = await factRows()
    const money = rows.filter((r) => r.usd !== null)
    expect(money.map((r) => [r.cost_type, r.model, r.usd])).toEqual([
      ['ai-credits-billed:interactive', 'Claude Sonnet 5.5', '0.100000'],
      ['ai-credits-billed:code-review', 'Code Review model', '0.900000'],
    ])
    expect(rows.some((r) => r.cost_type === 'ai-credits')).toBe(false)
    const [{ billed }] = await t.client<{ billed: string }[]>`SELECT SUM(cost_usd)::text AS billed FROM provider_usage_fact WHERE provider = 'github' AND teammate_id = ${a}::uuid`
    const [{ ledgerUsd }] = await t.client<{ ledgerUsd: string }[]>`SELECT SUM(actual_usd)::text AS "ledgerUsd" FROM reconciliation_record WHERE provider = 'github' AND teammate_id = ${a}::uuid AND status <> 'superseded'`
    expect(billed).toBe(ledgerUsd)
  })

  it('a residual under a cent goes to the largest model, so the parts add to the ledger to the micro-dollar', async () => {
    await pipeline([item('Model A', 100, { grossAmount: 1.0000004 }), item('Model B', 200, { grossAmount: 2.0000004 })], record('login-a', 300))
    const money = (await factRows()).filter((r) => r.usd !== null)
    expect(money.map((r) => [r.model, r.usd])).toEqual([['Model A', '1.000000'], ['Model B', '2.000001']])
    const [{ billed }] = await t.client<{ billed: string }[]>`SELECT SUM(cost_usd)::text AS billed FROM provider_usage_fact WHERE provider = 'github' AND teammate_id = ${a}::uuid`
    const [{ ledgerUsd }] = await t.client<{ ledgerUsd: string }[]>`SELECT SUM(actual_usd)::text AS "ledgerUsd" FROM reconciliation_record WHERE provider = 'github' AND teammate_id = ${a}::uuid AND status <> 'superseded'`
    expect(billed).toBe(ledgerUsd)
  })

  it('model tokens ride a costless row per model, and the harness token rows are not written beside them', async () => {
    await pipeline([withTokens(CHAT(10)), withTokens(REVIEW(90))])
    const tokenRows = (await factRows()).filter((r) => r.input !== null)
    expect(tokenRows.map((r) => [r.model, r.cost_type, r.input, r.output, r.cache_read, r.cache_write])).toEqual([
      ['Claude Sonnet 5.5', null, '1000', '200', '5000', '7'],
      ['Code Review model', null, '1000', '200', '5000', '7'],
    ])
  })

  it('the same model on two surfaces keeps its tokens apart, and a free model stays on its surface\'s panel', async () => {
    await pipeline([
      { ...item('Shared', 10), tokenInput: 10, tokenOutput: 1 } as GithubUsageItem,
      { ...item('Shared', 90, { sku: 'Copilot code review' }), tokenInput: 100, tokenOutput: 2 } as GithubUsageItem,
      { ...item('Free', 0, { sku: 'Copilot code review' }), tokenInput: 7, tokenOutput: 1 } as GithubUsageItem,
    ])
    const rows = (await factRows()).filter((r) => r.input !== null)
    expect(rows.map((r) => [r.model, r.cw, r.input])).toEqual([['Free', 'code-review', '7'], ['Shared', 'code-review', '100'], ['Shared', 'interactive', '10']])
    const [review] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
    const detail = await fetchProviderDayDetail(t.db as never, a, review!.id)
    expect(detail!.tokens).toBe(110)
    expect(detail!.by_model.map((m) => m.model).sort()).toEqual(['Free', 'Shared'])
  })

  it('one billed item without token counts keeps the metrics report\'s harness tokens', async () => {
    await pipeline([withTokens(CHAT(10)), REVIEW(90)])
    const harness = (await factRows()).filter((r) => r.model === null && r.input !== null)
    expect(harness.map((r) => [r.tool, r.input])).toEqual([['copilot-cli', '5']])
  })

  it('a surface billing did not price keeps its day-grain money off the priced surface\'s panel', async () => {
    await pipeline([CHAT(10), REVIEW(90)])
    await t.client`INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd)
      VALUES (${sourceForGithubEnterprise(ENT)}, 'github', ${a}::uuid, ${DAY}::date, 'copilot-cli', NULL, 'ai-credits', 5)`
    const [review] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
    const detail = await fetchProviderDayDetail(t.db as never, a, review!.id)
    expect(detail!.by_model.filter((m) => m.cost_usd !== null).map((m) => [m.model, m.cost_usd])).toEqual([['Code Review model', '0.90']])
  })

  it('the models of a panel add to the total it shows, not each rounded alone', async () => {
    await pipeline([item('M1', 0.6), item('M2', 0.6)], record('login-a', 1.2))
    const [row] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date AND surface = 'interactive'`
    const detail = await fetchProviderDayDetail(t.db as never, a, row!.id)
    expect(detail!.provider_cost_usd).toBe('0.01')
    expect(detail!.by_model.reduce((n, m) => n + Math.round(Number(m.cost_usd) * 100), 0)).toBe(1)
  })

  it('without billing tokens the metrics report still supplies the harness tokens, once', async () => {
    await pipeline([CHAT(10), REVIEW(90)])
    const harness = (await factRows()).filter((r) => r.input !== null)
    expect(harness.map((r) => [r.tool, r.model, r.input, r.output])).toEqual([['copilot-cli', null, '5', '5']])
  })

  it('the metrics record is counted once for a person-day split across surfaces', async () => {
    await pipeline([CHAT(10), REVIEW(60), AGENT(30)])
    const reqs = (await factRows()).filter((r) => r.requests !== null)
    expect(reqs.map((r) => [r.tool, r.model, r.requests])).toEqual([['copilot-cli', 'gpt-5', '4']])
    const lines = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM reconciliation_record WHERE provider = 'github' AND teammate_id = ${a}::uuid AND status <> 'superseded' AND raw::text LIKE '%"record"%'`
    expect(lines[0]!.n).toBe('1')
  })

  it('items that do not explain the ledger keep the day-grain row', async () => {
    await pipeline([item('Model A', 100, { grossAmount: 1 }), item('Model B', 100, { grossAmount: 1 })], record('login-a', 200))
    await t.client`UPDATE reconciliation_record SET actual_usd = actual_usd + 0.05 WHERE provider = 'github' AND teammate_id = ${a}::uuid`
    await runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY, source: sourceForGithubEnterprise(ENT) })
    const money = (await factRows()).filter((r) => r.usd !== null)
    expect(money.map((r) => [r.cost_type, r.model, r.usd])).toEqual([['ai-credits', null, '2.050000']])
  })

  it('each surface row takes its own surface\'s models, never another\'s', async () => {
    await pipeline([CHAT(10), REVIEW(90)])
    expect(await children()).toEqual([
      { surface: 'code-review', model: 'Code Review model', usd: '0.900000' },
      { surface: 'interactive', model: 'Claude Sonnet 5.5', usd: '0.100000' },
    ])
  })

  it('the day panel shows the surface\'s own per-model dollars, with a surface title and no day-grain line', async () => {
    await pipeline([withTokens(CHAT(10)), withTokens(REVIEW(90))])
    const [review] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date AND surface = 'code-review'`
    const detail = await fetchProviderDayDetail(t.db as never, a, review!.id)
    expect(detail!.surface).toBe('code-review')
    expect(detail!.surfaces_used).toBeUndefined()
    expect(detail!.provider_cost_usd).toBe('0.90')
    expect(detail!.by_model.map((m) => [m.model, m.cost_usd, m.null_model_reason])).toEqual([['Code Review model', '0.90', null]])
  })

  it('a billed person-day is priced per surface: the surface view carries no App labels, a metrics line still does', async () => {
    await pipeline([CHAT(10), REVIEW(90)])
    const billed = await t.client<{ surface: string; labels: string[] | null }[]>`SELECT surface, surfaces_used AS labels FROM v_copilot_surface_daily WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date ORDER BY surface`
    expect(billed).toEqual([{ surface: 'code-review', labels: null }, { surface: 'interactive', labels: null }])
    await t.client`DELETE FROM reconciliation_record`
    await run(stub({ metrics: [record('login-a', 100)], billing: { 'login-a': createError({ statusCode: 403 }) } }))
    const line = await t.client<{ labels: string[] | null }[]>`SELECT surfaces_used AS labels FROM v_copilot_surface_daily WHERE teammate_id = ${a}::uuid AND day = ${DAY}::date`
    expect(line).toEqual([{ labels: ['interactive'] }])
  })

  it('Copilot models reach the usage lane, so Top models names them', async () => {
    await pipeline([CHAT(10), REVIEW(90)])
    const lane = await t.client<{ model: string | null; usd: string }[]>`
      SELECT model, SUM(cost_usd)::text AS usd FROM v_complete_usage
       WHERE teammate_id = ${a}::uuid AND tool = 'copilot-cli' AND (ts_event AT TIME ZONE 'UTC')::date = ${DAY}::date AND model IS NOT NULL
       GROUP BY model ORDER BY model`
    expect(lane).toEqual([{ model: 'Claude Sonnet 5.5', usd: '0.100000' }, { model: 'Code Review model', usd: '0.900000' }])
  })
})
