// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import bindHandler from '../../../server/api/v1/me/repo-groups/bind.post'
import getDefaultHandler from '../../../server/api/v1/me/copilot-default-project.get'
import putDefaultHandler from '../../../server/api/v1/me/copilot-default-project.put'
import { githubRepoFingerprint } from '../../../shared/projects/repo-fingerprint'

let t: TestDb
let regionId = ''
let ouId = ''
let devId = ''
let otherId = ''
let projMineId = ''
let projTheirsId = ''
let projThirdId = ''

const FP = githubRepoFingerprint('acme/group-repo')
const OTHER_FP = githubRepoFingerprint('acme/another-repo')
const S1 = '2a111111-2222-4333-8444-555566667777'
const S2 = '2b111111-2222-4333-8444-555566667777'
const S_OTHER_REPO = '2c111111-2222-4333-8444-555566667777'
const S_FOREIGN = '2f111111-2222-4333-8444-555566667777'

function ev(session: Session, body?: unknown, method = 'POST') {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const e = {
    method,
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method,
        url: '/x',
        body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return headers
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as never
}
const dev = (): Session =>
  ({
    teammateId: devId,
    email: 'rg-dev@x.test',
    displayName: 'Dev',
    role: 'developer',
    regionId,
    orgPath: 'rg.svc',
  }) as Session

type Handler = (e: never) => Promise<unknown>
const bind = (body: unknown) =>
  (bindHandler as Handler)(ev(dev(), body)) as Promise<{
    bound: boolean
    project_code: string
    placed_sessions: number
  }>
const statusOf = async (p: Promise<unknown>) => {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode
  }
}

async function seedSession(
  conv: string,
  fingerprint: string | null,
  teammateId = devId,
): Promise<void> {
  const inst = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${inst}','oid-${inst}','rg@x.test','${teammateId}','claude-code','tok-${inst}', now(), '${regionId}','${ouId}','unassigned')`)
  await t.client`INSERT INTO session_instance_report (claude_session_id, instance_id, repo_fingerprint) VALUES (${conv}, ${inst}::uuid, ${fingerprint})`
  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId: inst,
    claudeSessionId: conv,
    teammateId,
    projectId: null,
    regionId,
    orgUnitId: ouId,
    costOwningUnitId: null,
    tool: 'claude-code',
    model: 'claude-sonnet-4-6',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: '2.00',
    rateCardId: rc!.id,
    rateCardVersion: rc!.version,
    fidelityTier: 'tier-2',
    costBasis: 'telemetry-only',
    tsEvent: new Date(Date.now() - 1000),
  })
}

const sessionProject = async (conv: string) => {
  const rows = await t.client<
    { project_id: string | null }[]
  >`SELECT project_id::text AS project_id FROM session_assignment WHERE claude_session_id = ${conv} AND teammate_id = ${devId}::uuid`
  return rows[0]?.project_id ?? null
}
const liveBindings = () => t.client<
  {
    project_id: string
    repo_full_name: string | null
    repo_fingerprint: string
    bound_by: string
  }[]
>`
  SELECT project_id::text, repo_full_name, repo_fingerprint, bound_by::text FROM repo_project_map WHERE effective_to IS NULL`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'repo-group-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'repo-group-test-hmac-key-padded-well-beyond-32-chars'
  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'rg-r', displayName: 'RG R' })
    .returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'rg.svc', code: 'rg-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const mk = async (oid: string) =>
    (
      await t.db
        .insert(schema.teammate)
        .values({
          entraOid: `oid-${oid}`,
          email: `${oid}@x.test`,
          role: 'developer',
          regionId,
          orgUnitId: ouId,
        })
        .returning()
    )[0]!.id
  devId = await mk('rg-dev')
  otherId = await mk('rg-other')
  const mkProject = async (code: string) =>
    (
      await t.db
        .insert(schema.project)
        .values({
          code,
          codeHash: `h-${code}`,
          displayName: code,
          type: 'billable',
          regionId,
          costOwningUnitId: ouId,
        })
        .returning()
    )[0]!.id
  projMineId = await mkProject('RG-MINE')
  projTheirsId = await mkProject('RG-THEIRS')
  projThirdId = await mkProject('RG-THIRD')
  for (const p of [projMineId, projThirdId]) {
    await t.client.unsafe(
      `INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${p}','${devId}','[2026-01-01,2099-01-01)'::tstzrange)`,
    )
  }
  await seedSession(S1, FP)
  await seedSession(S2, FP)
  await seedSession(S_OTHER_REPO, OTHER_FP)
  await seedSession(S_FOREIGN, FP, otherId)
}, 90_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM repo_project_map`
  await t.client`DELETE FROM session_assignment`
  await t.client`DELETE FROM copilot_default_project`
})

describe('binding a repo group from Home', () => {
  it("binds the repository with no name, bound by the person, and places the person's waiting sessions from it", async () => {
    const out = await bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S1, S2] })
    expect(out).toEqual({ bound: true, project_code: 'RG-MINE', placed_sessions: 2 })
    expect(await liveBindings()).toEqual([
      { project_id: projMineId, repo_full_name: null, repo_fingerprint: FP, bound_by: devId },
    ])
    expect(await sessionProject(S1)).toBe(projMineId)
    expect(await sessionProject(S2)).toBe(projMineId)
    expect(await sessionProject(S_OTHER_REPO)).toBeNull()
  })

  it('leaves a session the person answered after the offer was drawn exactly as they answered it', async () => {
    await t.client`
      INSERT INTO session_assignment (claude_session_id, teammate_id, project_id)
      VALUES (${S2}, ${devId}::uuid, ${projThirdId}::uuid)`
    const out = await bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S1, S2] })
    expect(out).toEqual({ bound: true, project_code: 'RG-MINE', placed_sessions: 1 })
    expect(await sessionProject(S1)).toBe(projMineId)
    expect(await sessionProject(S2)).toBe(projThirdId)
  })

  it('refuses a project the person is not on, changing nothing', async () => {
    expect(
      await statusOf(bind({ repo_fingerprint: FP, project_id: projTheirsId, session_ids: [S1] })),
    ).toBe(404)
    expect(await liveBindings()).toHaveLength(0)
    expect(await sessionProject(S1)).toBeNull()
  })

  it('refuses a session from another repository or another person, changing nothing', async () => {
    expect(
      await statusOf(
        bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S1, S_OTHER_REPO] }),
      ),
    ).toBe(403)
    expect(
      await statusOf(
        bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S_FOREIGN] }),
      ),
    ).toBe(403)
    expect(await liveBindings()).toHaveLength(0)
    expect(await sessionProject(S1)).toBeNull()
  })

  it('a repository already bound to another project is refused and nothing is placed', async () => {
    await t.client`INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, repo_fingerprint, bound_by) VALUES ('github', 'acme/group-repo', ${projThirdId}::uuid, ${FP}, ${otherId}::uuid)`
    await expect(
      bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S1] }),
    ).rejects.toMatchObject({
      statusCode: 409,
      data: { detail: expect.stringContaining('RG-THIRD') },
    })
    expect(await sessionProject(S1)).toBeNull()
    expect((await liveBindings())[0]!.project_id).toBe(projThirdId)
  })

  it('the same project already holding it still places the sessions, binding nothing new', async () => {
    await bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S1] })
    const again = await bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [S2] })
    expect(again.bound).toBe(false)
    expect(await liveBindings()).toHaveLength(1)
    expect(await sessionProject(S2)).toBe(projMineId)
  })

  it('rejects a body that is not a fingerprint or has no sessions with 400', async () => {
    expect(
      await statusOf(bind({ repo_fingerprint: 'abc', project_id: projMineId, session_ids: [S1] })),
    ).toBe(400)
    expect(
      await statusOf(bind({ repo_fingerprint: FP, project_id: projMineId, session_ids: [] })),
    ).toBe(400)
  })
})

describe('the default Copilot project', () => {
  const read = () =>
    (getDefaultHandler as Handler)(ev(dev(), undefined, 'GET')) as Promise<{
      project: { code: string } | null
      set_at: string | null
    }>
  const write = (project_id: string | null) =>
    (putDefaultHandler as Handler)(ev(dev(), { project_id }, 'PUT')) as Promise<{
      project: { code: string } | null
    }>

  it('is empty at first, set to a project the person is on, changed, then cleared', async () => {
    expect(await read()).toEqual({ project: null, set_at: null, available: true, turns_on: null })
    expect((await write(projMineId)).project).toMatchObject({ code: 'RG-MINE' })
    expect((await write(projThirdId)).project).toMatchObject({ code: 'RG-THIRD' })
    expect((await read()).project).toMatchObject({ code: 'RG-THIRD' })
    expect((await write(null)).project).toBeNull()
    expect(await t.client`SELECT 1 FROM copilot_default_project`).toHaveLength(0)
  })

  it('gives the date while the organisation switch is waiting for it', async () => {
    const setOnFrom = (seconds: number) =>
      t.client`UPDATE governance_setting SET value_numeric = ${seconds} WHERE key = 'work.detection_on_from' AND scope_type = 'platform'`
    const [before] = await t.client<{ value: string }[]>`
      SELECT value_numeric::text AS value FROM governance_setting WHERE key = 'work.detection_on_from' AND scope_type = 'platform'`
    const nextYear = Math.floor(Date.now() / 1000) + 365 * 86_400
    await setOnFrom(nextYear)
    expect(await read()).toMatchObject({ available: false, turns_on: new Date(nextYear * 1000).toISOString() })
    await setOnFrom(Number(before!.value))
  })

  it('refuses a project the person is not on, leaving the setting as it was', async () => {
    await write(projMineId)
    expect(await statusOf(write(projTheirsId))).toBe(404)
    expect((await read()).project).toMatchObject({ code: 'RG-MINE' })
  })

  it("never reads or writes another person's setting", async () => {
    await t.client`INSERT INTO copilot_default_project (teammate_id, project_id) VALUES (${otherId}::uuid, ${projTheirsId}::uuid)`
    expect((await read()).project).toBeNull()
    await write(null)
    expect(
      await t.client`SELECT 1 FROM copilot_default_project WHERE teammate_id = ${otherId}::uuid`,
    ).toHaveLength(1)
  })
})
