// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession, type Session } from '../../helpers/auth'
import * as schema from '../../../drizzle/schema'
import assignHandler from '../../../server/api/v1/me/unaccounted/[id]/assign.post'
import untaggedHandler from '../../../server/api/v1/me/sessions/untagged.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let projectId = ''
let foreignProjectId = ''
let otherId = ''

function ev(opts: { session: Session; id: string; body?: unknown; method?: string }) {
  const method = opts.method ?? 'POST'
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method, path: '/x', context: { params: { id: opts.id } },
    node: {
      req: { method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>, statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof assignHandler>[0]
}
const sess = (): Session => ({ teammateId, email: 'ua@x.test', displayName: 'UA', role: 'developer', regionId, orgPath: 'ua' })

async function mkRecord(): Promise<string> {
  const [r] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId, day: '2026-06-10', tool: 'claude-code', costUsd: '15.000000', source: 'api-reconciled',
  }).returning({ id: schema.unaccountedUsage.id })
  return r!.id
}

beforeAll(async () => {
  t = await startTestDb(); process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ua', displayName: 'UA' }).returning(); regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'ua', code: 'ua-bu', displayName: 'UA', unitType: 'bu', isCostOwningUnit: true }).returning(); orgUnitId = ou!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-ua', email: 'ua@x.test', regionId, orgUnitId }).returning(); teammateId = tm!.id
  const [ot] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-ua-other', email: 'ua-other@x.test', regionId, orgUnitId }).returning(); otherId = ot!.id
  const [p]= await t.db.insert(schema.project).values({ code: 'UA-P', codeHash: 'h-ua-p', displayName: 'UA P', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning(); projectId = p!.id
  const [fp] = await t.db.insert(schema.project).values({ code: 'UA-F', codeHash: 'h-ua-f', displayName: 'UA F', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning(); foreignProjectId = fp!.id
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES (${projectId}::uuid, ${teammateId}::uuid, tstzrange(now() - interval '1 day', NULL))`
}, 180_000)

afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)
beforeEach(async () => { await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid` })

describe('unaccounted assign (§A slice 2)', () => {
  it('tags a record to a project the dev is a member of', async () => {
    const id = await mkRecord()
    const res = (await assignHandler(ev({ session: sess(), id, body: { project_id: projectId, activity: 'research' } }))) as { tagged: boolean }
    expect(res.tagged).toBe(true)
    const [row] = await t.client<{ project_id: string; activity: string; tagged_by: string }[]>`
      SELECT project_id::text AS project_id, activity, tagged_by::text AS tagged_by FROM unaccounted_usage WHERE id = ${id}::uuid`
    expect(row!.project_id).toBe(projectId)
    expect(row!.activity).toBe('research')
    expect(row!.tagged_by).toBe(teammateId)
  })

  it('rejects a project the dev is NOT a member of (403)', async () => {
    const id = await mkRecord()
    await expect(assignHandler(ev({ session: sess(), id, body: { project_id: foreignProjectId } }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it("rejects a record that isn't the caller's (404)", async () => {
    await expect(assignHandler(ev({ session: sess(), id: randomUUID(), body: { project_id: projectId } }))).rejects.toMatchObject({ statusCode: 404 })
  })

  it('project_id:null moves it back to needs-tagging (untag)', async () => {
    const id = await mkRecord()
    await assignHandler(ev({ session: sess(), id, body: { project_id: projectId } }))
    await assignHandler(ev({ session: sess(), id, body: { project_id: null } }))
    const [row] = await t.client<{ project_id: string | null }[]>`SELECT project_id::text AS project_id FROM unaccounted_usage WHERE id = ${id}::uuid`
    expect(row!.project_id).toBeNull()
  })
})

async function mkSurfaceRow(tool: string, surface: string, costUsd: string): Promise<string> {
  const [r] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId, day: '2026-06-10', tool, surface, costUsd, source: 'api-reconciled',
  }).returning({ id: schema.unaccountedUsage.id })
  return r!.id
}

const worklist = async () =>
  (await untaggedHandler(ev({ session: sess(), id: '', method: 'GET' }) as unknown as Parameters<typeof untaggedHandler>[0])) as {
    unaccounted: { id: string; tool: string; surface?: string; cost_usd: string }[]
  }

async function projectTotal(project: string, tool: string): Promise<number> {
  const [r] = await t.client<{ usd: string }[]>`
    SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
     WHERE teammate_id = ${teammateId}::uuid AND project_id = ${project}::uuid AND tool = ${tool}`
  return Number(r!.usd)
}

describe('unaccounted assign: one Copilot day, one row per surface', () => {
  it('tags the code-review row alone: its money moves to the project, the CLI / IDE row stays untagged and waiting, and the tag is audited', async () => {
    const interactive = await mkSurfaceRow('copilot-cli', 'interactive', '15.000000')
    const review = await mkSurfaceRow('copilot-cli', 'code-review', '7.000000')
    const before = await worklist()
    expect(before.unaccounted.filter((d) => d.tool === 'copilot-cli').map((d) => [d.surface, Number(d.cost_usd)]).sort()).toEqual([['code-review', 7], ['interactive', 15]])
    const projectBefore = await projectTotal(projectId, 'copilot-cli')

    await assignHandler(ev({ session: sess(), id: review, body: { project_id: projectId } }))

    expect(await projectTotal(projectId, 'copilot-cli')).toBeCloseTo(projectBefore + 7, 6)
    const rows = await t.client<{ id: string; project_id: string | null }[]>`SELECT id::text AS id, project_id::text AS project_id FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
    expect(rows.find((r) => r.id === interactive)!.project_id).toBeNull()
    expect(rows.find((r) => r.id === review)!.project_id).toBe(projectId)
    const after = await worklist()
    expect(after.unaccounted.map((d) => d.id)).toContain(interactive)
    expect(after.unaccounted.map((d) => d.id)).not.toContain(review)
    expect(after.unaccounted.find((d) => d.id === interactive)).toMatchObject({ surface: 'interactive', cost_usd: '15.0000' })
    const audit = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM audit_event WHERE event_type = 'unaccounted-usage-tagged' AND subject_id::text = ${review}`
    expect(Number(audit[0]!.n)).toBe(1)
  })

  it("refuses another person's surface row with a 404 and changes nothing", async () => {
    const review = await mkSurfaceRow('copilot-cli', 'code-review', '7.000000')
    const stranger: Session = { teammateId: otherId, email: 'ua-other@x.test', displayName: 'UO', role: 'developer', regionId, orgPath: 'ua' }
    await expect(assignHandler(ev({ session: stranger, id: review, body: { project_id: projectId } }))).rejects.toMatchObject({ statusCode: 404 })
    const [row] = await t.client<{ project_id: string | null }[]>`SELECT project_id::text AS project_id FROM unaccounted_usage WHERE id = ${review}::uuid`
    expect(row!.project_id).toBeNull()
  })

  it('tags a coding-agent day: its money moves to the project and v_complete_usage counts it once, before and after', async () => {
    const agent = await mkSurfaceRow('copilot-agent', 'coding-agent', '18.000000')
    const all = async () => {
      const [r] = await t.client<{ usd: string }[]>`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage WHERE teammate_id = ${teammateId}::uuid AND tool = 'copilot-agent'`
      return Number(r!.usd)
    }
    expect(await all()).toBeCloseTo(18, 6)
    expect(await projectTotal(projectId, 'copilot-agent')).toBe(0)
    const listed = await worklist()
    expect(listed.unaccounted.find((d) => d.id === agent)).toMatchObject({ tool: 'copilot-agent', surface: 'coding-agent' })

    await assignHandler(ev({ session: sess(), id: agent, body: { project_id: projectId } }))

    expect(await projectTotal(projectId, 'copilot-agent')).toBeCloseTo(18, 6)
    expect(await all()).toBeCloseTo(18, 6)
    expect((await worklist()).unaccounted.map((d) => d.id)).not.toContain(agent)
  })
})
