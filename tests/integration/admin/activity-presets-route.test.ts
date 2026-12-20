// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import listHandler from '../../../server/api/v1/admin/activity-presets.get'
import patchHandler from '../../../server/api/v1/admin/projects/[id].patch'

let t: TestDb
let regionId: string
let adminId: string
let projectId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'apr-r', displayName: 'APR R' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'apr.svc', code: 'apr-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [admin] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-apr-admin', email: 'apr-admin@x.test', role: 'admin', regionId, orgUnitId: ou!.id })
    .returning()
  adminId = admin!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'APR-1', codeHash: 'h-apr-1', displayName: 'APR 1', type: 'internal', regionId, costOwningUnitId: ou!.id })
    .returning()
  projectId = p!.id
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: { method: string; id?: string; query?: string; body?: unknown; session: Session }) {
  const url = '/x' + (opts.query ? `?${opts.query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: url,
    context: { params: opts.id ? { id: opts.id } : {} },
    node: {
      req: {
        method: opts.method,
        url,
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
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
  return e as unknown as Parameters<typeof patchHandler>[0]
}

const admin = (): Session => ({ teammateId: adminId, email: 'apr-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'apr.svc', issuedAt: new Date().toISOString() })

describe('activity presets', () => {
  it('lists the Software delivery preset with its items and roll-ups', async () => {
    const out = (await listHandler(ev({ method: 'GET', session: admin() }))) as unknown as { presets: { key: string; items: { label: string; rolls_up_to: string }[] }[] }
    const sd = out.presets.find((p) => p.key === 'software-delivery')!
    expect(sd.items.map((i) => i.label)).toContain('Bug Fix')
    expect(sd.items.find((i) => i.label === 'Operations')!.rolls_up_to.toLowerCase()).toBe('support and operations')
  })

  it('an admin sets and clears a budget preset; an unknown preset is refused', async () => {
    const out = (await listHandler(ev({ method: 'GET', session: admin() }))) as unknown as { presets: { id: string }[] }
    const id = out.presets[0]!.id
    const set = (await patchHandler(ev({ method: 'PATCH', id: projectId, body: { activity_preset_id: id }, session: admin() }))) as { activity_preset_id: string | null }
    expect(set.activity_preset_id).toBe(id)
    await expect(
      patchHandler(ev({ method: 'PATCH', id: projectId, body: { activity_preset_id: '9a1e0000-0000-4000-8000-000000000001' }, session: admin() })),
    ).rejects.toMatchObject({ statusCode: 422 })
    const cleared = (await patchHandler(ev({ method: 'PATCH', id: projectId, body: { activity_preset_id: null }, session: admin() }))) as { activity_preset_id: string | null }
    expect(cleared.activity_preset_id).toBeNull()
  })
})
