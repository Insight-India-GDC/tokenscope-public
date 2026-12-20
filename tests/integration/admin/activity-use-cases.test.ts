// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import listHandler from '../../../server/api/v1/admin/activity-types/index.get'
import createActivity from '../../../server/api/v1/admin/activity-types/index.post'
import createHandler from '../../../server/api/v1/admin/activity-types/[id]/use-cases.post'
import patchHandler from '../../../server/api/v1/admin/activity-types/[id]/use-cases/[useCaseId].patch'

let t: TestDb
let regionA: string
let regionB: string
let ouA: string
let adminAId: string
let adminBId: string
let platformId: string
let devAId: string
let development: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [ra] = await t.db.insert(schema.region).values({ code: 'uc-a', displayName: 'UC A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'uc-b', displayName: 'UC B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: regionA, path: 'uca.svc', code: 'uca-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  ouA = ou!.id
  const mk = async (oid: string, role: 'admin' | 'platform-admin' | 'developer', regionId: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-${oid}`, email: `${oid}@x.test`, role, regionId, orgUnitId: ouA })
      .returning()
    return row!.id
  }
  adminAId = await mk('uc-admin-a', 'admin', regionA)
  adminBId = await mk('uc-admin-b', 'admin', regionB)
  platformId = await mk('uc-platform', 'platform-admin', regionA)
  devAId = await mk('uc-dev', 'developer', regionA)

  const rows = await t.client<{ id: string }[]>`SELECT id::text AS id FROM activity_type WHERE region_id IS NULL AND lower(label) = 'development'`
  development = rows[0]!.id
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: { method: string; params?: Record<string, string>; query?: string; body?: unknown; session: Session }) {
  const url = '/x' + (opts.query ? `?${opts.query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: url,
    context: { params: opts.params ?? {} },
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

const sess = (teammateId: string, role: Session['role'], regionId: string): Session => ({
  teammateId, email: `${teammateId}@x.test`, displayName: 'T', role, regionId, orgPath: 'uca.svc', issuedAt: new Date().toISOString(),
})
const adminA = () => sess(adminAId, 'admin', regionA)
const adminB = () => sess(adminBId, 'admin', regionB)
const platformAdmin = () => sess(platformId, 'platform-admin', regionA)
const dev = () => sess(devAId, 'developer', regionA)

interface UseCase { id: string; label: string; region_id: string | null; is_standard: boolean; is_active: boolean; scope: string; sort_order: number }
interface ListResp { activity_types: { id: string; label: string; use_cases: UseCase[] }[] }

const post = (id: string, body: unknown, session: Session) =>
  createHandler(ev({ method: 'POST', params: { id }, body, session })) as Promise<UseCase>
const patch = (id: string, useCaseId: string, body: unknown, session: Session) =>
  patchHandler(ev({ method: 'PATCH', params: { id, useCaseId }, body, session })) as Promise<UseCase>

describe('GET: each activity carries its use cases', () => {
  it("lists the standard use cases under development, and only this region's own", async () => {
    const mine = await post(development, { region_id: regionA, label: 'list-check mine' }, adminA())
    await post(development, { region_id: regionB, label: 'list-check theirs' }, adminB())
    const out = (await listHandler(ev({ method: 'GET', query: `region_id=${regionA}`, session: adminA() }))) as ListResp
    const act = out.activity_types.find((a) => a.id === development)!
    const labels = act.use_cases.map((u) => u.label)
    expect(labels).toContain('bug fix')
    expect(act.use_cases.find((u) => u.label === 'bug fix')).toMatchObject({ is_standard: true, scope: 'global', region_id: null })
    expect(labels).toContain('list-check mine')
    expect(labels).not.toContain('list-check theirs')
    expect(act.use_cases.find((u) => u.id === mine.id)).toMatchObject({ is_standard: false, scope: 'region', is_active: true })
  })
})

describe('POST: add a use case', () => {
  it('a region admin adds one in their own region, audited', async () => {
    const out = await post(development, { region_id: regionA, label: '  migration  ' }, adminA())
    expect(out).toMatchObject({ label: 'migration', region_id: regionA, is_standard: false, is_active: true, scope: 'region' })
    const audit = await t.client`SELECT payload FROM audit_event WHERE event_type = 'activity-use-case-created' AND subject_id = ${out.id}`
    expect(audit.length).toBe(1)
  })

  it('a repeat label in the same activity and region is a 409, whatever its case; another region may reuse it', async () => {
    await post(development, { region_id: regionA, label: 'Spike work' }, adminA())
    await expect(post(development, { region_id: regionA, label: 'spike WORK' }, adminA())).rejects.toMatchObject({ statusCode: 409 })
    await expect(post(development, { region_id: regionA, label: 'Bug fix' }, platformAdmin())).resolves.toMatchObject({ scope: 'region' })
    await expect(post(development, { region_id: regionB, label: 'spike work' }, adminB())).resolves.toMatchObject({ region_id: regionB })
  })

  it('refuses a label that is empty or over 64 characters (400)', async () => {
    await expect(post(development, { region_id: regionA, label: '   ' }, adminA())).rejects.toMatchObject({ statusCode: 400 })
    await expect(post(development, { region_id: regionA, label: 'x'.repeat(65) }, adminA())).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a region admin cannot add to another region (403) or add a standard use case (403)', async () => {
    await expect(post(development, { region_id: regionB, label: 'cross' }, adminA())).rejects.toMatchObject({ statusCode: 403 })
    await expect(post(development, { region_id: null, label: 'standard attempt' }, adminA())).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a developer is refused (403), and an unknown activity is a 404', async () => {
    await expect(post(development, { region_id: regionA, label: 'dev try' }, dev())).rejects.toMatchObject({ statusCode: 403 })
    await expect(
      post('9a1e0000-0000-4000-8000-0000000000ff', { region_id: regionA, label: 'nowhere' }, adminA()),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it("a use case cannot sit under another region's own activity (400)", async () => {
    const act = (await createActivity(
      ev({ method: 'POST', body: { region_id: regionB, label: 'uc-b-only' }, session: adminB() }),
    )) as { id: string }
    await expect(post(act.id, { region_id: regionA, label: 'wrong region' }, adminA())).rejects.toMatchObject({ statusCode: 400 })
    await expect(post(act.id, { region_id: regionB, label: 'right region' }, adminB())).resolves.toMatchObject({ region_id: regionB })
  })
})

describe('PATCH: rename, deactivate, reorder', () => {
  it('a region admin renames, deactivates and reorders their own use case, audited', async () => {
    const uc = await post(development, { region_id: regionA, label: 'patch me' }, adminA())
    expect(await patch(development, uc.id, { label: 'patched' }, adminA())).toMatchObject({ label: 'patched' })
    expect(await patch(development, uc.id, { is_active: false }, adminA())).toMatchObject({ is_active: false })
    expect(await patch(development, uc.id, { sort_order: 7 }, adminA())).toMatchObject({ sort_order: 7 })
    const audit = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'activity-use-case-updated' AND subject_id = ${uc.id}`
    expect(audit.length).toBe(3)
  })

  it('a rename onto an existing label is a 409; an empty body is a 400', async () => {
    const a = await post(development, { region_id: regionA, label: 'patch dup one' }, adminA())
    await post(development, { region_id: regionA, label: 'patch dup two' }, adminA())
    await expect(patch(development, a.id, { label: 'Patch Dup Two' }, adminA())).rejects.toMatchObject({ statusCode: 409 })
    await expect(patch(development, a.id, {}, adminA())).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a region admin cannot change a standard use case (403); an admin of all regions can', async () => {
    const rows = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM activity_use_case WHERE region_id IS NULL AND activity_type_id = ${development}::uuid AND label = 'docs'`
    const std = rows[0]!.id
    await expect(patch(development, std, { is_active: false }, adminA())).rejects.toMatchObject({ statusCode: 403 })
    expect(await patch(development, std, { is_active: false }, platformAdmin())).toMatchObject({ is_active: false, scope: 'global' })
    await patch(development, std, { is_active: true }, platformAdmin())
  })

  it("another region's admin cannot change it (403), a developer cannot (403), a wrong activity id is a 404", async () => {
    const uc = await post(development, { region_id: regionA, label: 'guarded' }, adminA())
    await expect(patch(development, uc.id, { label: 'stolen' }, adminB())).rejects.toMatchObject({ statusCode: 403 })
    await expect(patch(development, uc.id, { label: 'dev' }, dev())).rejects.toMatchObject({ statusCode: 403 })
    const other = (await t.client<{ id: string }[]>`SELECT id::text AS id FROM activity_type WHERE region_id IS NULL AND lower(label) = 'testing'`)[0]!.id
    await expect(patch(other, uc.id, { label: 'x' }, adminA())).rejects.toMatchObject({ statusCode: 404 })
  })
})
