// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { setWorkTx } from '../../../server/work/set-work'
import { tagSessionTx } from '../../../server/utils/tag-session'
import { applySessionWork, loadSessionWork } from '../../../server/work/join'
import { runSessionGc } from '../../../server/workers/session-gc'
import type { SetWorkBody } from '../../../shared/work/stretch'

let t: TestDb
let regionId: string
let ouId: string
let aliceId: string
let bobId: string
let instanceId: string

interface Vals {
  claudeSessionId?: string
  tsEvent?: Date
  activity?: string | null
  useCase?: string | null
  workItem?: string | null
  workSource?: string | null
}

const NOW = new Date('2026-12-12T14:00:00Z')
const min = (m: number) => new Date(NOW.getTime() - m * 60_000)
const ITEM = 'widgets#1566'

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ws-r', displayName: 'WS R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ws.svc', code: 'ws-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const mk = async (oid: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, role: 'developer', regionId, orgUnitId: ouId })
      .returning()
    return tm!.id
  }
  aliceId = await mk('ws-alice')
  bobId = await mk('ws-bob')
  instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','ws-alice','ws-alice@x.test','${aliceId}','claude-code','tok-${instanceId}', now(), '${regionId}','${ouId}','unassigned')`)
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client.unsafe(`DELETE FROM work_stretch; DELETE FROM work_item_delivery; DELETE FROM work_source_preference;`)
  await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 0 WHERE key IN ('work.assistant_source','work.detection_source')`)
})

let seq = 0
async function seedRow(session: string, teammateId: string, tsEvent: Date, extra: Record<string, unknown> = {}) {
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  seq += 1
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: session, teammateId, projectId: null, regionId, orgUnitId: ouId,
    costOwningUnitId: null, tool: 'claude-code', model: `claude-sonnet-4-6-${seq}`, tokenType: 'output', tokens: 1000n,
    costUsd: '1.00', rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2', costBasis: 'telemetry-only',
    tsEvent, activity: 'Telemetry', ...extra,
  } as never)
}

const call = (teammateId: string, body: Partial<SetWorkBody> & { session_id: string; source: SetWorkBody['source'] }, now = NOW) =>
  t.db.transaction((tx) =>
    setWorkTx(tx as never, { teammateId, regionId }, body as SetWorkBody, { actorSystem: 'test-work', now }),
  )

async function rows(session: string, teammateId: string) {
  return t.client.unsafe<{ activity: string | null; use_case: string | null; work_item: string | null; work_source: string | null }[]>(
    `SELECT activity, use_case, work_item, work_source FROM attribution_record
      WHERE claude_session_id = '${session}' AND teammate_id = '${teammateId}' ORDER BY ts_event`,
  )
}

const stretchCount = async (session: string) =>
  Number((await t.client.unsafe(`SELECT count(*)::int AS n FROM work_stretch WHERE claude_session_id = '${session}'`))[0]!.n)

describe('placement', () => {
  it('Development, Review, Rework on one work item: three stretches, each row lands by timestamp', async () => {
    const S = 'ws-place-1'
    for (const m of [200, 150, 100, 50, 10]) await seedRow(S, aliceId, min(m))
    await call(aliceId, { session_id: S, activity: 'development', work_item: ITEM, use_case: 'BUG FIX', source: 'orchestrator', from: min(180).toISOString() })
    await call(aliceId, { session_id: S, activity: 'Review', work_item: ITEM, source: 'orchestrator', from: min(120).toISOString() })
    const last = await call(aliceId, { session_id: S, activity: 'Rework', work_item: ITEM, source: 'orchestrator', from: min(60).toISOString() })
    expect(await stretchCount(S)).toBe(3)
    expect(last.placed_rows).toBe(2)
    const got = await rows(S, aliceId)
    expect(got.map((r) => r.activity)).toEqual(['Telemetry', 'Development', 'Review', 'Rework', 'Rework'])
    expect(got.map((r) => r.use_case)).toEqual([null, 'bug fix', null, null, null])
    expect(got.map((r) => r.work_item)).toEqual([null, ITEM, ITEM, ITEM, ITEM])
    expect(got.map((r) => r.work_source)).toEqual([null, 'orchestrator', 'orchestrator', 'orchestrator', 'orchestrator'])
  })

  it('a later stretch does not move earlier spend', async () => {
    const S = 'ws-place-2'
    await seedRow(S, aliceId, min(30))
    await seedRow(S, aliceId, min(5))
    await call(aliceId, { session_id: S, activity: 'Development', work_item: 'PROJ-1', source: 'person', from: min(20).toISOString() })
    const got = await rows(S, aliceId)
    expect(got[0]).toMatchObject({ activity: 'Telemetry', work_item: null })
    expect(got[1]).toMatchObject({ activity: 'Development', work_item: 'PROJ-1' })
  })

  it('refuses a from more than 24 hours back and one before the last change; stores nothing', async () => {
    const S = 'ws-place-3'
    await expect(call(aliceId, { session_id: S, activity: 'Development', source: 'orchestrator', from: min(25 * 60).toISOString() })).rejects.toMatchObject({ statusCode: 400 })
    await expect(call(aliceId, { session_id: S, activity: 'Development', source: 'person', from: min(8 * 24 * 60).toISOString() })).rejects.toMatchObject({ statusCode: 400 })
    await call(aliceId, { session_id: S, activity: 'Development', source: 'person', from: min(30).toISOString() })
    await expect(call(aliceId, { session_id: S, activity: 'Review', source: 'person', from: min(31).toISOString() })).rejects.toMatchObject({
      statusCode: 400,
      data: { detail: expect.stringContaining(min(30).toISOString()) },
    })
    expect(await stretchCount(S)).toBe(1)
  })

  it('refuses an unknown activity and a use case under another activity, naming the valid ones', async () => {
    const S = 'ws-place-4'
    await expect(call(aliceId, { session_id: S, activity: 'Basket weaving', source: 'person' })).rejects.toMatchObject({
      statusCode: 400,
      data: { detail: expect.stringContaining('Development') },
    })
    await expect(call(aliceId, { session_id: S, activity: 'Review', use_case: 'bug fix', source: 'person' })).rejects.toMatchObject({
      statusCode: 400,
      data: { detail: expect.stringContaining('PR review') },
    })
    expect(await stretchCount(S)).toBe(0)
  })

  it('stores no use case as NULL', async () => {
    const S = 'ws-place-5'
    await seedRow(S, aliceId, min(5))
    const res = await call(aliceId, { session_id: S, activity: 'Development', source: 'person', from: min(10).toISOString() })
    expect(res.stretch?.use_case).toBeNull()
    expect((await rows(S, aliceId))[0]!.use_case).toBeNull()
  })

  it('a stretch set before the first telemetry is applied by the joiner', async () => {
    const S = 'ws-join-1'
    await call(aliceId, { session_id: S, activity: 'Review', work_item: ITEM, use_case: 'PR review', source: 'orchestrator' })
    const early = { values: { claudeSessionId: S, tsEvent: min(5), activity: 'Telemetry' } as Vals }
    const late = { values: { claudeSessionId: S, tsEvent: new Date(NOW.getTime() + 60_000), activity: 'Telemetry' } as Vals }
    applySessionWork([early, late], await loadSessionWork(t.db as never, aliceId, [S]))
    expect(early.values.activity).toBe('Telemetry')
    expect(late.values).toMatchObject({ activity: 'Review', useCase: 'PR review', workItem: ITEM, workSource: 'orchestrator' })
  })
})

describe('precedence', () => {
  it('detection after orchestrator is refused and names the current source', async () => {
    const S = 'ws-prec-1'
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform'`)
    await call(aliceId, { session_id: S, activity: 'Development', source: 'orchestrator', from: min(10).toISOString() })
    const res = await call(aliceId, { session_id: S, activity: 'Review', source: 'detection' })
    expect(res).toEqual({ applied: false, reason: 'overruled', current_source: 'orchestrator' })
    expect(await stretchCount(S)).toBe(1)
  })

  it('person beats everything; a lower source after a person stretch is refused', async () => {
    const S = 'ws-prec-2'
    await call(aliceId, { session_id: S, activity: 'Development', source: 'orchestrator', from: min(10).toISOString() })
    expect((await call(aliceId, { session_id: S, activity: 'Review', source: 'person', from: min(5).toISOString() })).applied).toBe(true)
    expect((await call(aliceId, { session_id: S, activity: 'Rework', source: 'orchestrator' })).reason).toBe('overruled')
  })

  it('stores a repository fingerprint from any source only while the detection switch is on', async () => {
    const fp = 'a'.repeat(64)
    const repoOf = async (session: string) =>
      (await t.client.unsafe<{ repo: string | null }[]>(`SELECT repo_fingerprint AS repo FROM work_stretch WHERE claude_session_id = '${session}'`))[0]!.repo
    expect((await call(aliceId, { session_id: 'ws-fp-off', activity: 'Development', source: 'orchestrator', repo: fp })).applied).toBe(true)
    expect(await repoOf('ws-fp-off')).toBeNull()
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform'`)
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_on_from'`)
    expect((await call(aliceId, { session_id: 'ws-fp-on', activity: 'Development', source: 'orchestrator', repo: fp })).applied).toBe(true)
    expect(await repoOf('ws-fp-on')).toBe(fp)
  })

  it('assistant and detection are refused while the admin switch is off, and after the person opts out', async () => {
    const S = 'ws-prec-3'
    expect(await call(aliceId, { session_id: S, activity: 'Development', source: 'assistant' })).toEqual({ applied: false, reason: 'source-off' })
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.assistant_source' AND scope_type = 'platform'`)
    expect((await call(aliceId, { session_id: S, activity: 'Development', source: 'assistant' })).applied).toBe(true)
    await t.client.unsafe(`INSERT INTO work_source_preference (teammate_id, assistant_off) VALUES ('${aliceId}', TRUE)`)
    expect(await call(aliceId, { session_id: 'ws-prec-3b', activity: 'Development', source: 'assistant' })).toEqual({ applied: false, reason: 'opted-out' })
    expect(await stretchCount('ws-prec-3b')).toBe(0)
  })
})

describe('delivered', () => {
  it('a delivered-only call marks the work item and sets no stretch', async () => {
    const S = 'ws-del-1'
    const res = await call(aliceId, { session_id: S, work_item: ITEM, delivered: true, source: 'orchestrator' })
    expect(res).toEqual({ applied: true, delivered: true })
    expect(await stretchCount(S)).toBe(0)
    const marks = await t.client.unsafe(`SELECT work_item FROM work_item_delivery WHERE teammate_id = '${aliceId}'`)
    expect(marks.map((m) => m.work_item)).toEqual([ITEM])
  })

  it('delivered with an activity inserts the stretch and the mark', async () => {
    const S = 'ws-del-2'
    const res = await call(aliceId, { session_id: S, activity: 'Release', work_item: 'PROJ-9', delivered: true, source: 'person' })
    expect(res).toMatchObject({ applied: true, delivered: true })
    expect(await stretchCount(S)).toBe(1)
  })
})

describe('whole-session tag and other teammates', () => {
  it("tag_session on a finished session changes the whole session's activity and leaves person-stretch rows alone", async () => {
    const S = 'ws-tag-1'
    for (const m of [300, 200, 100]) await seedRow(S, aliceId, min(m))
    await call(aliceId, { session_id: S, activity: 'Development', work_item: ITEM, source: 'orchestrator', from: min(250).toISOString() })
    await call(aliceId, { session_id: S, activity: 'Review', work_item: ITEM, source: 'person', from: min(150).toISOString() })
    await t.db.transaction((tx) =>
      tagSessionTx(tx as never, aliceId, S, { setProject: false, projectVal: null, setActivity: true, activityVal: 'Research' }, { actorSystem: 'test-tag' }),
    )
    const got = await rows(S, aliceId)
    expect(got.map((r) => r.activity)).toEqual(['Research', 'Research', 'Review'])
    expect(got.map((r) => r.use_case)).toEqual([null, null, null])
    await t.db.transaction((tx) =>
      tagSessionTx(tx as never, aliceId, S, { setProject: false, projectVal: null, setActivity: true, activityVal: null }, { actorSystem: 'test-tag' }),
    )
    expect((await rows(S, aliceId)).map((r) => r.activity)).toEqual([null, 'Development', 'Review'])
  })

  it("teammate B setting a stretch on teammate A's session id places nothing of A's", async () => {
    const S = 'ws-other-1'
    await seedRow(S, aliceId, min(5))
    const res = await call(bobId, { session_id: S, activity: 'Development', work_item: ITEM, source: 'person', from: min(10).toISOString() })
    expect(res.placed_rows).toBe(0)
    expect(await rows(S, aliceId)).toEqual([{ activity: 'Telemetry', use_case: null, work_item: null, work_source: null }])
  })
})

describe('session gc', () => {
  it('drops a stretch that placed nothing after the TTL, keeps one with rows and a young one', async () => {
    const placed = 'ws-gc-placed'
    await seedRow(placed, aliceId, min(5))
    await call(aliceId, { session_id: placed, activity: 'Development', source: 'person', from: min(10).toISOString() })
    await call(aliceId, { session_id: 'ws-gc-old', activity: 'Development', source: 'person' })
    await call(aliceId, { session_id: 'ws-gc-young', activity: 'Development', source: 'person' })
    await t.client.unsafe(`UPDATE work_stretch SET created_at = now() - interval '31 days' WHERE claude_session_id IN ('${placed}', 'ws-gc-old')`)
    const result = await runSessionGc(t.db as never, new Date())
    expect(result.workStretchesDeleted).toBe(1)
    const left = await t.client.unsafe(`SELECT claude_session_id FROM work_stretch ORDER BY 1`)
    expect(left.map((r) => r.claude_session_id)).toEqual(['ws-gc-placed', 'ws-gc-young'])
  })
})

