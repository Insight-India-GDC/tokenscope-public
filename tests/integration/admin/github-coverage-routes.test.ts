// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession, type Session } from '../../helpers/auth'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import coverageGet from '../../../server/api/v1/admin/reconciliation/github/coverage.get'
import coverageRecheck from '../../../server/api/v1/admin/reconciliation/github/coverage-recheck.post'

const stub = vi.hoisted(() => ({
  organizations: [] as Array<{ id: number; login: string }>,
  pagesCapped: false,
  failCensus: null as unknown,
  installationDetails: {} as Record<string, { status: string; installationId?: number; appId?: number }>,
}))

vi.mock('../../../server/reconciliation/adapters/github-client', () => {
  class GithubCopilotClient {
    async listInstallableOrganizations() {
      if (stub.failCensus) throw stub.failCensus
      return { organizations: stub.organizations, pagesCapped: stub.pagesCapped, shortPageBreak: !stub.pagesCapped }
    }
    static withApp(..._args: unknown[]) {
      return new GithubCopilotClient()
    }
    static withPat(..._args: unknown[]) {
      return new GithubCopilotClient()
    }
  }
  return { GithubCopilotClient }
})
vi.mock('../../../server/reconciliation/adapters/github-app-auth', () => {
  class GithubAppAuth {
    constructor(
      public appId: string,
      public value: string,
    ) {}
    async orgInstallationDetail(org: string) {
      return stub.installationDetails[org] ?? { status: 'not-found' }
    }
  }
  return { GithubAppAuth }
})

let t: TestDb
let regionId = ''
let ouId = ''
let adminId = ''
let devId = ''
let entId = ''

process.env.NUXT_GITHUB_APP_KEY_COV = 'stub-app-key-mocked-auth-never-parses-it'

function ev(opts: { session: Session; method: 'GET' | 'POST'; query?: Record<string, string>; body?: unknown; origin?: string | null; clockAt?: string }) {
  const path = opts.query ? `/x?${new URLSearchParams(opts.query).toString()}` : '/x'
  const headers: Record<string, string> = { host: 'localhost:3450', 'content-type': 'application/json' }
  if (opts.origin !== null) headers.origin = opts.origin ?? 'http://localhost:3450'
  const e = {
    method: opts.method,
    path,
    context: { params: {}, ...(opts.clockAt ? { serverClock: resolveServerClock(new Date(opts.clockAt)) } : {}) },
    node: {
      req: { method: opts.method, url: path, body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof coverageGet>[0]
}
const admin = (): Session => ({ teammateId: adminId, email: 'a@x.test', displayName: 'A', role: 'platform-admin', regionId, orgPath: 'd.svc' })
const dev = (): Session => ({ teammateId: devId, email: 'd@x.test', displayName: 'D', role: 'developer', regionId, orgPath: 'd.svc' })

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'cov-r', displayName: 'Cov R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'cov.svc', code: 'cov-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const [a] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cov-a', email: 'a@x.test', role: 'platform-admin', regionId, orgUnitId: ouId }).returning()
  adminId = a!.id
  const [d] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cov-d', email: 'd@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  devId = d!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM provider_org_coverage`
  await t.client`DELETE FROM provider_enterprise_coverage_census`
  await t.client`DELETE FROM provider_org WHERE provider = 'github'`
  await t.client`DELETE FROM provider_enterprise WHERE provider = 'github'`
  stub.organizations = []
  stub.pagesCapped = false
  stub.failCensus = null
  stub.installationDetails = {}
  const [e] = await t.db
    .insert(schema.providerEnterprise)
    .values({
      provider: 'github',
      externalId: 'cov-ent',
      displayName: 'Cov Ent',
      reconciliationMode: 'reconciled',
      credentialSecretName: 'cov',
      githubAppId: '424242',
    })
    .returning()
  entId = e!.id
})

describe('route source files are not accidentally git-ignored', () => {
  it('every Workstream D route file is tracked by git (none sit under a colliding coverage/ directory)', () => {
    const files = [
      'server/api/v1/admin/reconciliation/github/coverage.get.ts',
      'server/api/v1/admin/reconciliation/github/coverage-recheck.post.ts',
    ]
    for (const f of files) {
      const result = spawnSync('git', ['check-ignore', '--quiet', f], { cwd: process.cwd() })
      expect(result.status, `${f} is git-ignored (likely a coverage/ directory collision)`).toBe(1)
    }
  })
})

describe('GET /admin/reconciliation/github/coverage', () => {
  it('RBAC: a developer is forbidden', async () => {
    await expect(coverageGet(ev({ session: dev(), method: 'GET' }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('an invalid enterpriseId is a 400', async () => {
    await expect(coverageGet(ev({ session: admin(), method: 'GET', query: { enterpriseId: 'not-a-uuid' } }))).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('an unknown enterpriseId is a 404', async () => {
    await expect(
      coverageGet(ev({ session: admin(), method: 'GET', query: { enterpriseId: '00000000-0000-0000-0000-000000000000' } })),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('an enterprise never swept reads as never-observed (available: false, stale: false)', async () => {
    const res = (await coverageGet(ev({ session: admin(), method: 'GET', query: { enterpriseId: entId } }))) as {
      coverage: { census: { available: boolean; stale: boolean } }
    }
    expect(res.coverage.census).toMatchObject({ available: false, stale: false, observedAt: null })
  })

  it('with no enterpriseId, returns coverage for every github enterprise', async () => {
    const res = (await coverageGet(ev({ session: admin(), method: 'GET' }))) as { coverage: Array<{ enterpriseId: string }> }
    expect(res.coverage.some((c) => c.enterpriseId === entId)).toBe(true)
  })
})

describe('POST /admin/reconciliation/github/coverage-recheck', () => {
  it('RBAC: a developer is forbidden', async () => {
    await expect(coverageRecheck(ev({ session: dev(), method: 'POST', body: { enterpriseId: entId } }))).rejects.toMatchObject({
      statusCode: 403,
    })
  })

  it('CSRF: a cross-origin POST is rejected', async () => {
    await expect(
      coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: entId }, origin: 'https://evil.example.com' })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('Zod: a malformed body is a 400', async () => {
    await expect(coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: 'nope' } }))).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('404: an unknown enterpriseId', async () => {
    await expect(
      coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: '00000000-0000-0000-0000-000000000000' } })),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('400: a non-github enterprise', async () => {
    const [anth] = await t.db
      .insert(schema.providerEnterprise)
      .values({ provider: 'anthropic', externalId: 'anth-ent', displayName: 'Anth Ent' })
      .returning()
    await expect(coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: anth!.id } }))).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('computes live, persists, audits (triggered + completed), and returns the fresh result', async () => {
    stub.organizations = [{ id: 1, login: 'onboard-me' }]
    stub.installationDetails = { 'onboard-me': { status: 'not-found' } }

    const res = (await coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: entId } }))) as {
      result: { census: { available: boolean; orgCount: number }; summary: { denominator: number | null; states: Record<string, number> } }
    }
    expect(res.result.census).toMatchObject({ available: true, orgCount: 1 })
    expect(res.result.summary.denominator).toBe(1)
    expect(res.result.summary.states['not-installed']).toBe(1)

    const getRes = (await coverageGet(ev({ session: admin(), method: 'GET', query: { enterpriseId: entId } }))) as {
      coverage: { census: { available: boolean }; orgs: Array<{ org: string; state: string }> }
    }
    expect(getRes.coverage.census.available).toBe(true)
    expect(getRes.coverage.orgs).toEqual([{ org: 'onboard-me', state: 'not-installed', providerOrgId: null, observedAt: expect.any(String), stale: false, lastObservedState: 'not-installed' }])

    const audits = await t.client<{ event_type: string }[]>`
      SELECT event_type FROM audit_event WHERE subject_id = ${entId}::uuid AND event_type LIKE 'github-coverage-%' ORDER BY event_type`
    expect(audits.map((a) => a.event_type)).toEqual(['github-coverage-recheck-completed', 'github-coverage-recheck-triggered'])
  })

  it('a capability denial still recomputes/persists a KNOWN org state (never a blanket failure)', async () => {
    const [org] = await t.client<{ id: string }[]>`
      INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id)
      VALUES ('github', 'known-org', 'known-org', ${entId}) RETURNING id::text AS id`
    stub.failCensus = { data: { detail: 'installable_organizations returned HTTP 403', status: 502 } }
    stub.installationDetails = { 'known-org': { status: 'suspended', installationId: 1, appId: 424242 } }

    const res = (await coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: entId } }))) as {
      result: { census: { available: boolean; reason: string | null }; orgs: Array<{ org: string; state: string }> }
    }
    expect(res.result.census).toMatchObject({ available: false, reason: 'capability-denied' })
    expect(res.result.orgs).toEqual([{ org: 'known-org', state: 'suspended', providerOrgId: org!.id }])
  })

  it('a manual recheck reconciles coverage alerts instead of stranding them after overwriting the prior state', async () => {
    await t.client`
      INSERT INTO provider_org
        (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
      VALUES ('github', 'recover-org', 'recover-org', ${entId}::uuid, ${ouId}::uuid)
    `
    stub.organizations = [{ id: 1, login: 'recover-org' }]
    stub.installationDetails = {
      'recover-org': { status: 'suspended', installationId: 1, appId: 424242 },
    }
    await coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: entId } }))

    const [{ openBefore }] = await t.client<{ openBefore: string }[]>`
      SELECT count(*)::text AS "openBefore"
      FROM alert_condition
      WHERE kind = 'github-coverage-gap'
        AND subject_key = ${`github-coverage:${entId}:org:recover-org`}
        AND cleared_at IS NULL
    `
    expect(Number(openBefore)).toBe(1)

    stub.installationDetails = {
      'recover-org': { status: 'active', installationId: 1, appId: 424242 },
    }
    await coverageRecheck(ev({ session: admin(), method: 'POST', body: { enterpriseId: entId } }))

    const [{ resolvedAfter }] = await t.client<{ resolvedAfter: string }[]>`
      SELECT count(*)::text AS "resolvedAfter"
      FROM alert_condition
      WHERE kind = 'github-coverage-gap'
        AND subject_key = ${`github-coverage:${entId}:org:recover-org`}
        AND cleared_at IS NOT NULL
    `
    expect(Number(resolvedAfter)).toBe(1)
    const [{ stillOpen }] = await t.client<{ stillOpen: string }[]>`
      SELECT count(*)::text AS "stillOpen" FROM alert_condition
       WHERE kind = 'github-coverage-gap' AND subject_key LIKE ${`github-coverage:${entId}:%`} AND cleared_at IS NULL`
    expect(Number(stillOpen)).toBe(0)
  })
})

describe('GET /admin/reconciliation/github/coverage: the repository fill rate', () => {
  const CLOCK = '2026-12-12T09:00:00Z'
  const put = (month: string, total: number, named: number) =>
    t.client`INSERT INTO copilot_repo_naming_month (provider_enterprise_id, month, items_total, items_named)
             VALUES (${entId}::uuid, ${month}::date, ${total}, ${named})`
  type Res = { copilot_repository_naming: { month: string; items_total: number; items_named: number; percent: number | null } }

  afterEach(async () => {
    await t.client`DELETE FROM copilot_repo_naming_month`
  })

  it('reports the last full UTC month and ignores the month in progress', async () => {
    await put('2026-11-01', 8, 2)
    await put('2026-12-01', 10, 10)
    const res = (await coverageGet(ev({ session: admin(), method: 'GET', clockAt: CLOCK }))) as unknown as Res
    expect(res.copilot_repository_naming).toEqual({ month: '2026-11-01', items_total: 8, items_named: 2, percent: 25 })
  })

  it('reports no percentage when last month had no Copilot billing items', async () => {
    const res = (await coverageGet(ev({ session: admin(), method: 'GET', clockAt: CLOCK, query: { enterpriseId: entId } }))) as unknown as Res
    expect(res.copilot_repository_naming).toEqual({ month: '2026-11-01', items_total: 0, items_named: 0, percent: null })
  })

  it('sums every enterprise without an enterpriseId, and one enterprise with it', async () => {
    const [other] = await t.db
      .insert(schema.providerEnterprise)
      .values({ provider: 'github', externalId: 'cov-ent-2', displayName: 'Two', reconciliationMode: 'reconciled' })
      .returning()
    await put('2026-11-01', 4, 4)
    await t.client`INSERT INTO copilot_repo_naming_month (provider_enterprise_id, month, items_total, items_named)
                   VALUES (${other!.id}::uuid, '2026-11-01', 4, 0)`
    const all = (await coverageGet(ev({ session: admin(), method: 'GET', clockAt: CLOCK }))) as unknown as Res
    expect(all.copilot_repository_naming.percent).toBe(50)
    const one = (await coverageGet(ev({ session: admin(), method: 'GET', clockAt: CLOCK, query: { enterpriseId: entId } }))) as unknown as Res
    expect(one.copilot_repository_naming.percent).toBe(100)
  })

  it('RBAC: a developer gets no figure', async () => {
    await expect(coverageGet(ev({ session: dev(), method: 'GET', clockAt: CLOCK }))).rejects.toMatchObject({ statusCode: 403 })
  })
})
