// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import indexGet from '../../../server/api/v1/admin/classification/index.get'
import healthGet from '../../../server/api/v1/admin/classification/health.get'
import rulesPost from '../../../server/api/v1/admin/classification/rules.post'
import rulePatch from '../../../server/api/v1/admin/classification/rules/[id].patch'
import ruleDelete from '../../../server/api/v1/admin/classification/rules/[id].delete'
import rulesOrder from '../../../server/api/v1/admin/classification/rules/order.put'
import switchPut from '../../../server/api/v1/admin/classification/switch.put'
import { MAX_CLASSIFICATION_RULES } from '../../../shared/classification/rules'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'

let t: TestDb
let regionId: string
let ouId: string
let platformId: string
let adminId: string
let devId: string
let developmentUseCase: string | null = null

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'cl-r', displayName: 'CL R' })
    .returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cl.svc', code: 'cl-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const mk = async (oid: string, role: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, role, regionId, orgUnitId: ouId } as never)
      .returning()
    return tm!.id
  }
  platformId = await mk('oid-cl-platform', 'platform-admin')
  adminId = await mk('oid-cl-admin', 'admin')
  devId = await mk('oid-cl-dev', 'developer')
  const uc = await t.client.unsafe(`
    SELECT uc.label FROM activity_use_case uc JOIN activity_type at ON at.id = uc.activity_type_id
     WHERE lower(at.label) = 'development' AND uc.is_active AND at.is_active LIMIT 1`)
  developmentUseCase = (uc[0]?.label as string | undefined) ?? null
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: {
  method: string
  body?: unknown
  session: Session
  params?: Record<string, string>
}) {
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.params ?? {} },
    node: {
      req: {
        method: opts.method,
        url: '/x',
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return {
            host: 'localhost:3450',
            origin: 'http://localhost:3450',
            'content-type': 'application/json',
          }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) {
          return this._headers[n.toLowerCase()]
        },
        setHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        removeHeader(n: string) {
          this._headers[n.toLowerCase()] = ''
        },
        appendHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof indexGet>[0]
}

const sessionOf = (id: string, role: string): Session =>
  ({
    teammateId: id,
    email: `${role}@x.test`,
    displayName: role,
    role,
    regionId,
    orgPath: 'cl.svc',
  }) as Session
const platform = () => sessionOf(platformId, 'platform-admin')

interface Reply {
  id: string
  detail: string
  pattern: string
  use_case: string | null
  state: string
  switch: unknown
  from: string
  through: string
  rule_limit: number
  rules: { id: string }[]
  vocabulary: { label: string }[]
  tools: { tool: string; placed_share: number | null }[]
}

async function call(handler: unknown, opts: Parameters<typeof ev>[0]) {
  try {
    return {
      status: 200,
      body: (await (handler as (e: unknown) => Promise<unknown>)(ev(opts))) as Reply,
    }
  } catch (e) {
    const err = e as { statusCode?: number; data?: { detail?: string } }
    return { status: err.statusCode ?? 500, body: { detail: err.data?.detail } as Reply }
  }
}

const rule = (over: Record<string, unknown> = {}) => ({
  field: 'path',
  match_type: 'glob',
  pattern: 'migrations/**',
  activity: 'development',
  ...over,
})

describe('admin only', () => {
  it('refuses a region admin and a developer on every route', async () => {
    for (const s of [sessionOf(adminId, 'admin'), sessionOf(devId, 'developer')]) {
      expect((await call(indexGet, { method: 'GET', session: s })).status).toBe(403)
      expect((await call(healthGet, { method: 'GET', session: s })).status).toBe(403)
      expect((await call(rulesPost, { method: 'POST', session: s, body: rule() })).status).toBe(403)
      expect(
        (await call(switchPut, { method: 'PUT', session: s, body: { action: 'keep-off' } })).status,
      ).toBe(403)
    }
  })
})

describe('rules', () => {
  it('adds a rule with the region vocabulary label, in the order added, and audits it', async () => {
    const first = await call(rulesPost, { method: 'POST', session: platform(), body: rule() })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      field: 'path',
      match_type: 'glob',
      pattern: 'migrations/**',
      activity: 'Development',
      use_case: null,
    })
    const second = await call(rulesPost, {
      method: 'POST',
      session: platform(),
      body: rule({ pattern: 'docs/**', activity: 'Review' }),
    })
    const list = await call(indexGet, { method: 'GET', session: platform() })
    expect(list.body.rules.map((r) => r.id)).toEqual([first.body.id, second.body.id])
    expect(list.body.rule_limit).toBe(MAX_CLASSIFICATION_RULES)
    expect(list.body.vocabulary.map((v) => v.label)).toContain('Development')
    const audit = await t.client.unsafe(
      `SELECT 1 FROM audit_event WHERE event_type = 'classification-rule-created' AND actor_teammate_id = '${platformId}'`,
    )
    expect(audit.length).toBe(2)
  })

  it.each(['(a|b)*', '^migrations/.*$', 'src/[ab]/**', 'a{1,2}*', 'a\\b*', 'a+b*'])(
    'refuses the regular expression %s',
    async (pattern) => {
      const res = await call(rulesPost, {
        method: 'POST',
        session: platform(),
        body: rule({ pattern }),
      })
      expect(res.status).toBe(400)
    },
  )

  it('refuses a wildcard in an exact rule, an unknown activity and a use case of another activity', async () => {
    expect(
      (
        await call(rulesPost, {
          method: 'POST',
          session: platform(),
          body: rule({ match_type: 'exact', pattern: 'a*' }),
        })
      ).status,
    ).toBe(400)
    const unknown = await call(rulesPost, {
      method: 'POST',
      session: platform(),
      body: rule({ activity: 'Basket weaving' }),
    })
    expect(unknown.status).toBe(400)
    expect(unknown.body.detail).toMatch(/Valid activities/)
    const wrong = await call(rulesPost, {
      method: 'POST',
      session: platform(),
      body: rule({ use_case: 'Not a use case of Development' }),
    })
    expect(wrong.status).toBe(400)
  })

  it('takes a use case of the activity, canonicalised', async () => {
    if (!developmentUseCase) return
    const res = await call(rulesPost, {
      method: 'POST',
      session: platform(),
      body: rule({ pattern: 'uc/**', use_case: developmentUseCase.toUpperCase() }),
    })
    expect(res.status).toBe(200)
    expect(res.body.use_case).toBe(developmentUseCase)
  })

  it('updates, reorders and deletes, and a stale order is a conflict', async () => {
    const list = (await call(indexGet, { method: 'GET', session: platform() })).body.rules as {
      id: string
    }[]
    const [a, b] = list
    const patched = await call(rulePatch, {
      method: 'PATCH',
      session: platform(),
      params: { id: a!.id },
      body: rule({ pattern: 'db/**' }),
    })
    expect(patched.status).toBe(200)
    expect(patched.body.pattern).toBe('db/**')
    const reversed = [...list].reverse().map((r) => r.id)
    const moved = await call(rulesOrder, {
      method: 'PUT',
      session: platform(),
      body: { ids: reversed },
    })
    expect(moved.status).toBe(200)
    expect(moved.body.rules.map((r) => r.id)).toEqual(reversed)
    expect(
      (await call(rulesOrder, { method: 'PUT', session: platform(), body: { ids: [a!.id] } }))
        .status,
    ).toBe(409)
    expect(
      (await call(ruleDelete, { method: 'DELETE', session: platform(), params: { id: b!.id } }))
        .body,
    ).toEqual({ id: b!.id, deleted: true })
    expect(
      (await call(ruleDelete, { method: 'DELETE', session: platform(), params: { id: b!.id } }))
        .status,
    ).toBe(404)
    expect(
      (
        await call(rulePatch, {
          method: 'PATCH',
          session: platform(),
          params: { id: 'nope' },
          body: rule(),
        })
      ).status,
    ).toBe(400)
  })

  it('refuses the 201st rule', async () => {
    const have = Number(
      (await t.client.unsafe('SELECT count(*)::int AS n FROM classification_rule'))[0]!.n,
    )
    await t.client.unsafe(`
      INSERT INTO classification_rule (field, match_type, pattern, activity, sort_order)
      SELECT 'path', 'exact', 'fill-' || g, 'Development', 1000 + g FROM generate_series(1, ${MAX_CLASSIFICATION_RULES - have}) g`)
    const res = await call(rulesPost, {
      method: 'POST',
      session: platform(),
      body: rule({ pattern: 'one/too/many/**' }),
    })
    expect(res.status).toBe(409)
    expect(
      Number((await t.client.unsafe('SELECT count(*)::int AS n FROM classification_rule'))[0]!.n),
    ).toBe(MAX_CLASSIFICATION_RULES)
    await t.client.unsafe('DELETE FROM classification_rule')
  })
})

describe('the switch', () => {
  it('reads on for a new install, keeps it off, and turns it on now with no date', async () => {
    const read = async () =>
      (await call(indexGet, { method: 'GET', session: platform() })).body.switch
    await t.client.unsafe(
      `UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform'`,
    )
    await t.client.unsafe(
      `UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_on_from'`,
    )
    expect(await read()).toEqual({ state: 'on', on_from: null })

    const future = Math.floor(Date.now() / 1000) + 7 * 86_400
    await t.client.unsafe(
      `UPDATE governance_setting SET value_numeric = ${future} WHERE key = 'work.detection_on_from'`,
    )
    expect(await read()).toMatchObject({
      state: 'pending',
      on_from: new Date(future * 1000).toISOString(),
    })

    expect(
      (await call(switchPut, { method: 'PUT', session: platform(), body: { action: 'keep-off' } }))
        .body.state,
    ).toBe('off')
    expect(
      (await call(switchPut, { method: 'PUT', session: platform(), body: { action: 'on-now' } }))
        .body,
    ).toEqual({ state: 'on', on_from: null })
    expect(
      (await call(switchPut, { method: 'PUT', session: platform(), body: { action: 'sideways' } }))
        .status,
    ).toBe(400)
    const audit = await t.client.unsafe(
      `SELECT 1 FROM audit_event WHERE event_type = 'classification-switch-changed'`,
    )
    expect(audit.length).toBe(2)
  })
})

describe('health', () => {
  it('says no spend yet, then reads shares from the last 30 settled days and counts late drops', async () => {
    const empty = (await call(healthGet, { method: 'GET', session: platform() })).body
    expect(empty.tools.map((x) => [x.tool, x.placed_share])).toEqual([
      ['claude-code', null],
      ['copilot', null],
    ])

    const clock = resolveServerClock(new Date())
    const inside = shiftUtcDay(clock.settledThrough, -3)
    const outside = shiftUtcDay(clock.settledThrough, -45)
    await t.client.unsafe(`
      INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('9a1e0000-0000-4000-8000-0000000c1a55', 'CL-P', 'h-cl-p', 'CL P', 'billable', '${regionId}', '${ouId}')`)
    const row = (
      day: string,
      tool: string,
      usd: number,
      project: boolean,
      activity: string | null,
    ) =>
      t.client.unsafe(`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, activity, cost_usd, tokens, record_count)
      VALUES ('${day}', '${devId}', '${regionId}', '${ouId}', ${project ? "'9a1e0000-0000-4000-8000-0000000c1a55'" : 'NULL'},
              '${tool}', 'provider-usage', 'own-tag', ${activity ? `'${activity}'` : 'NULL'}, ${usd}, 0, 1)`)
    await row(inside, 'claude-code', 60, true, 'Development')
    await row(inside, 'claude-code', 20, true, null)
    await row(inside, 'claude-code', 20, false, null)
    await row(outside, 'claude-code', 1000, false, null)
    await t.client.unsafe(
      `INSERT INTO classification_late_drop (day, tool, count) VALUES ('${inside}', 'copilot-cli', 2), ('${inside}', 'copilot-app', 1), ('${outside}', 'claude-code', 9)`,
    )

    const health = (await call(healthGet, { method: 'GET', session: platform() })).body
    expect(health.through).toBe(clock.settledThrough)
    expect(health.from).toBe(shiftUtcDay(clock.settledThrough, -29))
    const claude = health.tools.find((x) => x.tool === 'claude-code')
    expect(claude).toMatchObject({
      spend_usd: 100,
      placed_share: 0.8,
      classified_share: 0.6,
      late_drops: 0,
    })
    expect(health.tools.find((x) => x.tool === 'copilot')).toMatchObject({
      placed_share: null,
      late_drops: 3,
    })
  })
})
