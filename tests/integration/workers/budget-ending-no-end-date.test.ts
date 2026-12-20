// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { runBudgetEnding } from '../../../server/workers/budget-ending'
import setupGet from '../../../server/api/v1/me/projects/[code]/setup.get'
import ackPost from '../../../server/api/v1/projects/[id]/budget-end-ack.post'
import allocationsPost from '../../../server/api/v1/allocations/index.post'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { ProjectSetupResponse } from '../../../shared/projects/setup'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const MANAGER = U(0x1203a)
const CONTRIBUTOR = U(0x1203b)
const NOW = new Date('2026-12-18T10:00:00Z')
const clock = resolveServerClock(NOW)

let t: TestDb
let regionId = ''
let unitId = ''
let seedAudit = ''
const ids: Record<string, string> = {}

type Handler = (e: never) => Promise<unknown>

const session = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: id, role: 'developer', regionId, orgPath: 'nebe', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(who: string, opts: { method: string; params: Record<string, string>; body?: unknown }) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.params, serverClock: clock },
    node: {
      req: { method: opts.method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, headers },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session(who))
  return e as never
}

const pageAlert = async (code: string, who = MANAGER) =>
  ((await (setupGet as Handler)(ev(who, { method: 'GET', params: { code } }))) as ProjectSetupResponse).budget_end

async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? 500
  }
}

async function mkProject(code: string, endDate: string | null): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, ${endDate}::timestamptz) RETURNING id::text AS id`
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES (${p!.id}::uuid, ${MANAGER}::uuid, '[2026-01-01T00:00:00Z,)', 'manager')`
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES (${p!.id}::uuid, ${CONTRIBUTOR}::uuid, '[2026-01-01T00:00:00Z,)', 'member')`
  ids[code] = p!.id
  return p!.id
}

async function baseline(projectId: string, usd: number, from: string, until: string | null): Promise<void> {
  await t.client.unsafe(
    `INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
     VALUES ('project', '${projectId}', NULL, ${usd}, tstzrange('${from}T00:00:00Z'::timestamptz, ${until ? `'${until}T00:00:00Z'::timestamptz` : 'NULL'}), 'baseline', '${seedAudit}')`,
  )
}

const liveFor = async (who: string) => {
  const rows = await t.client<{ item: string; pid: string }[]>`
    SELECT i.id::text AS item, l->'facts'->>'projectId' AS pid
      FROM inbox_item i, jsonb_array_elements(i.body->'lines') l
     WHERE i.category = 'budget-ending' AND i.recipient_teammate_id = ${who}::uuid AND i.ack_state IN ('unread', 'read', 'acknowledged')
     ORDER BY 2`
  return { items: new Set(rows.map((r) => r.item)).size, projects: rows.map((r) => r.pid) }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('nebe', 'NEBE') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'nebe', 'default', 'NEBE', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const id of [MANAGER, CONTRIBUTOR]) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${id}, ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  }
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  seedAudit = seed!.id

  await baseline(await mkProject('NE-RENEW', null), 1000, '2026-12-01', '2027-01-01')
  await baseline(await mkProject('NE-MEANT', null), 1000, '2026-12-01', '2027-01-01')
  const later = await mkProject('NE-LATER', null)
  await baseline(later, 1000, '2026-12-01', '2027-01-01')
  await baseline(later, 1000, '2027-01-01', '2027-02-01')
  await baseline(await mkProject('NE-OPEN', null), 1000, '2026-12-01', null)
  await baseline(await mkProject('NE-ENDED', '2026-12-10T00:00:00Z'), 1000, '2026-11-01', '2026-12-01')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('a project with no end date whose last budget day is inside the window', () => {
  it('the scan raises one Inbox item for its managers only, never for a later or open-ended budget or a project that has ended', async () => {
    const res = await runBudgetEnding(t.db, { now: NOW })
    expect(res.projectsScanned).toBe(2)
    expect(res.raised).toBe(2)
    expect(await liveFor(MANAGER)).toEqual({ items: 1, projects: [ids['NE-RENEW'], ids['NE-MEANT']].sort() })
    expect(await liveFor(CONTRIBUTOR)).toEqual({ items: 0, projects: [] })
  })

  it('the page route shows the same alert, renewing the last budget for the next month at its monthly rate', async () => {
    expect(await pageAlert('NE-RENEW')).toEqual({
      last_budget_day: '2026-12-31',
      project_last_day: null,
      days_left: 13,
      renewal: {
        monthly_usd: '1000.00',
        total_usd: '1000.00',
        months: 1,
        from: '2027-01-01T00:00:00.000000Z',
        until: '2027-02-01T00:00:00.000000Z',
        first_day: '2027-01-01',
        last_day: '2027-01-31',
        recent: null,
      },
    })
    expect(await pageAlert('NE-LATER')).toBeNull()
    expect(await pageAlert('NE-OPEN')).toBeNull()
    expect(await pageAlert('NE-ENDED')).toBeNull()
  })

  it('a contributor is refused the page alert', async () => {
    expect(await statusOf((setupGet as Handler)(ev(CONTRIBUTOR, { method: 'GET', params: { code: 'NE-RENEW' } })))).toBe(403)
  })

  it('Renew through the ordinary budget route closes the page alert and the Inbox item together', async () => {
    const offered = (await pageAlert('NE-RENEW'))!.renewal
    const body = { project_id: ids['NE-RENEW'], budget_usd: offered.monthly_usd, effective: `[${offered.from},${offered.until})` }
    expect(await statusOf((allocationsPost as Handler)(ev(CONTRIBUTOR, { method: 'POST', params: {}, body })))).toBe(403)
    await (allocationsPost as Handler)(ev(MANAGER, { method: 'POST', params: {}, body }))
    const [made] = await t.client<{ usd: string; lo: string; hi: string }[]>`
      SELECT budget_usd::text AS usd, (lower(effective) AT TIME ZONE 'UTC')::date::text AS lo, (upper(effective) AT TIME ZONE 'UTC')::date::text AS hi
        FROM allocation WHERE scope_id = ${ids['NE-RENEW']!}::uuid AND allocation_kind = 'baseline' AND lower(effective) = '2027-01-01T00:00:00Z'::timestamptz`
    expect({ usd: Number(made!.usd), lo: made!.lo, hi: made!.hi }).toEqual({ usd: 1000, lo: '2027-01-01', hi: '2027-02-01' })
    expect(await pageAlert('NE-RENEW')).toBeNull()
    const res = await runBudgetEnding(t.db, { now: NOW })
    expect(res.raised).toBe(0)
    expect(await liveFor(MANAGER)).toEqual({ items: 1, projects: [ids['NE-MEANT']] })
  })

  it('the manager saying it is meant to end closes both, and reruns keep it closed', async () => {
    await (ackPost as Handler)(ev(MANAGER, { method: 'POST', params: { id: ids['NE-MEANT']! }, body: { budget_end_day: '2026-12-31' } }))
    expect(await liveFor(MANAGER)).toEqual({ items: 0, projects: [] })
    expect(await pageAlert('NE-MEANT')).toBeNull()
    await runBudgetEnding(t.db, { now: NOW })
    expect(await liveFor(MANAGER)).toEqual({ items: 0, projects: [] })
  })
})
