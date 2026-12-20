// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { issueEmitCredential } from '../../../server/auth/emit-credential'
import postWork, { WORK_CALLS_PER_HOUR } from '../../../server/api/v1/instances/[instanceId]/work.post'
import getSettings from '../../../server/api/v1/instances/[instanceId]/work-settings.get'
import putSettings from '../../../server/api/v1/instances/[instanceId]/work-settings.put'

let t: TestDb
let regionId: string
let ouId: string
let aliceId: string
let bobId: string

const SESSION = '9a1e0000-0000-4000-8000-0000000c5e55'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'wr-test-key-padded-well-beyond-thirty-two-chars'
  process.env.NUXT_SESSION_SECRET = 'wr-test-secret-padded-to-thirty-two-chars!!'
  resetHmacKeyForTests()

  const [r] = await t.db.insert(schema.region).values({ code: 'wr-r', displayName: 'WR R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'wr.svc', code: 'wr-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const mk = async (oid: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, role: 'developer', regionId, orgUnitId: ouId })
      .returning()
    return tm!.id
  }
  aliceId = await mk('oid-wr-alice')
  bobId = await mk('oid-wr-bob')
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function enrolInstance(teammateId: string, opts: { ended?: boolean } = {}): Promise<string> {
  const instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, ts_start, ts_actual_end, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','oid-wr','wr@x.test','${teammateId}','claude-code',NOW(),${opts.ended ? 'NOW()' : 'NULL'},'${regionId}','${ouId}','unassigned')`)
  return instanceId
}

async function tokenFor(teammateId: string): Promise<string> {
  const cred = await issueEmitCredential(t.db as never, teammateId)
  return cred.tokens.access_token
}

function event(method: string, instanceId: string, token: string, body: unknown) {
  return {
    method,
    path: '/x',
    context: { params: { instanceId } },
    node: {
      req: { method, url: '/x', body, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } },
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
}

async function call(handler: unknown, method: string, instanceId: string, token: string, body?: unknown) {
  const ev = event(method, instanceId, token, body)
  try {
    const result = await (handler as (e: unknown) => Promise<unknown>)(ev)
    return { status: ev.node.res.statusCode, body: result as Record<string, unknown> }
  } catch (e) {
    const err = e as { statusCode?: number; statusMessage?: string; data?: unknown }
    return { status: err.statusCode, statusMessage: err.statusMessage, data: err.data }
  }
}

async function seedRow(teammateId: string, instanceId: string, session: string, tsEvent: Date) {
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: session, teammateId, projectId: null, regionId, orgUnitId: ouId,
    costOwningUnitId: null, tool: 'claude-code', model: 'claude-sonnet-4-6', tokenType: 'output', tokens: 1000n,
    costUsd: '1.00', rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2', costBasis: 'telemetry-only',
    tsEvent, activity: 'Telemetry',
  } as never)
}

describe('POST /instances/:id/work', () => {
  it('sets a stretch for the owner and places the rows already written', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    await seedRow(aliceId, instanceId, SESSION, new Date(Date.now() - 60_000))
    const res = await call(postWork, 'POST', instanceId, token, {
      session_id: SESSION, activity: 'Review', work_item: 'widgets#1566', source: 'orchestrator', from: new Date(Date.now() - 120_000).toISOString(),
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ applied: true, placed_rows: 1, stretch: { activity: 'Review', work_item: 'widgets#1566', source: 'orchestrator' } })
  })

  it("teammate B's stretch on teammate A's session id, through B's own instance, leaves A's rows alone", async () => {
    const aliceInstance = await enrolInstance(aliceId)
    const bobInstance = await enrolInstance(bobId)
    const aliceSession = '9a1e0000-0000-4000-8000-0000000a11ce'
    await seedRow(aliceId, aliceInstance, aliceSession, new Date(Date.now() - 60_000))
    const res = await call(postWork, 'POST', bobInstance, await tokenFor(bobId), {
      session_id: aliceSession, activity: 'Development', work_item: 'PROJ-1', source: 'person', from: new Date(Date.now() - 120_000).toISOString(),
    })
    expect(res.body).toMatchObject({ applied: true, placed_rows: 0 })
    const rows = await t.client.unsafe(`SELECT activity, work_item, work_source FROM attribution_record WHERE claude_session_id = '${aliceSession}'`)
    expect(rows).toEqual([{ activity: 'Telemetry', work_item: null, work_source: null }])
    const mine = await t.client.unsafe(`SELECT teammate_id::text AS id FROM work_stretch WHERE claude_session_id = '${aliceSession}'`)
    expect(mine.map((r) => r.id)).toEqual([bobId])
  })

  it('400s an unknown activity and a malformed body', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    expect((await call(postWork, 'POST', instanceId, token, { session_id: SESSION, activity: 'Basket weaving', source: 'person' })).status).toBe(400)
    expect((await call(postWork, 'POST', instanceId, token, { session_id: SESSION, source: 'person' })).status).toBe(400)
    expect((await call(postWork, 'POST', instanceId, token, { session_id: SESSION, activity: 'Review', source: 'nobody' })).status).toBe(400)
  })

  it('404s a non-owner, byte-identical to an unknown instance, and refuses an ended instance', async () => {
    const instanceId = await enrolInstance(aliceId)
    const bobToken = await tokenFor(bobId)
    const body = { session_id: SESSION, activity: 'Review', source: 'person' }
    const notOwned = await call(postWork, 'POST', instanceId, bobToken, body)
    expect(notOwned.status).toBe(404)
    expect(notOwned).toEqual(await call(postWork, 'POST', randomUUID(), bobToken, body))
    const ended = await enrolInstance(aliceId, { ended: true })
    expect((await call(postWork, 'POST', ended, await tokenFor(aliceId), body)).status).toBe(401)
    expect((await call(postWork, 'POST', instanceId, 'not-a-token', body)).status).toBe(401)
  })

  it('counts each call once toward the hourly limit, delivery-only calls included', async () => {
    const instanceId = await enrolInstance(bobId)
    const token = await tokenFor(bobId)
    const delivered = { session_id: SESSION, work_item: 'PROJ-9', delivered: true, source: 'person' }
    const counted = async () =>
      Number((await t.client.unsafe(`SELECT count(DISTINCT ts_recorded)::int AS n FROM audit_event
        WHERE actor_teammate_id = '${bobId}' AND event_type IN ('work-stretch-set', 'work-item-delivered')
          AND ts_recorded > now() - interval '1 hour'`))[0]!.n)
    const before = await counted()
    expect((await call(postWork, 'POST', instanceId, token, delivered)).status).toBe(200)
    expect(await counted()).toBe(before + 1)
    const both = { session_id: SESSION, activity: 'Review', work_item: 'PROJ-8', delivered: true, source: 'person' }
    expect((await call(postWork, 'POST', instanceId, token, both)).status).toBe(200)
    expect(await counted()).toBe(before + 2)
    await t.client.unsafe(`
      INSERT INTO audit_event (event_type, actor_teammate_id, actor_system, subject_kind, payload, ts_recorded)
      SELECT 'work-item-delivered', '${bobId}'::uuid, 'instance-work', 'session', '{}'::jsonb, now() - g * interval '1 second'
        FROM generate_series(1, ${WORK_CALLS_PER_HOUR - before - 3}) AS g`)
    expect(await counted()).toBe(WORK_CALLS_PER_HOUR - 1)
    expect((await call(postWork, 'POST', instanceId, token, { ...delivered, work_item: 'PROJ-7' })).status).toBe(200)
    expect(await counted()).toBe(WORK_CALLS_PER_HOUR)
    expect((await call(postWork, 'POST', instanceId, token, delivered)).status).toBe(429)
    const stretches = await t.client.unsafe(`SELECT 1 FROM work_stretch WHERE teammate_id = '${bobId}' AND work_item = 'PROJ-9'`)
    expect(stretches.length).toBe(0)
  })
})

describe('work-settings', () => {
  it('reads the switches, takes a personal opt-out, and audits it', async () => {
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform'`)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const before = await call(getSettings, 'GET', instanceId, token)
    expect(before.body).toMatchObject({ detection: { org_on: true, opted_out: false, effective: true }, assistant: { org_on: false, effective: false } })
    const after = await call(putSettings, 'PUT', instanceId, token, { detection_off: true })
    expect(after.body).toMatchObject({ detection: { org_on: true, opted_out: true, effective: false } })
    const audit = await t.client.unsafe(`SELECT 1 FROM audit_event WHERE event_type = 'work-source-preference-changed' AND actor_teammate_id = '${aliceId}'`)
    expect(audit.length).toBe(1)
    expect((await call(putSettings, 'PUT', instanceId, token, {})).status).toBe(400)
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_source'`)
    await t.client.unsafe(`DELETE FROM work_source_preference WHERE teammate_id = '${aliceId}'`)
  })
})

describe('auto-classification: detection stretches', () => {
  const FP = 'ab'.repeat(32)
  const detection = (over: Record<string, unknown> = {}) => ({
    session_id: SESSION, activity: 'Development', work_item: 'repo#7', source: 'detection', ...over,
  })
  const setSwitch = async (on: number, onFrom: number) => {
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = ${on} WHERE key = 'work.detection_source' AND scope_type = 'platform'`)
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = ${onFrom} WHERE key = 'work.detection_on_from' AND scope_type = 'platform'`)
  }
  const stretches = async (teammateId: string, session: string) =>
    t.client.unsafe(`SELECT activity, repo_fingerprint, ts_from FROM work_stretch WHERE teammate_id = '${teammateId}' AND claude_session_id = '${session}' ORDER BY ts_from`)

  it('a repeat of a stretch answers with the stored one and writes nothing, even after a later change', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0001'
    const from1 = new Date(Date.now() - 600_000).toISOString()
    const from2 = new Date(Date.now() - 300_000).toISOString()
    const first = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, from: from1 }))
    expect(first.body).toMatchObject({ applied: true, stretch: { activity: 'Development', work_item: 'repo#7' } })
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: 'Review', from: from2 }))).body).toMatchObject({ applied: true })
    const again = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, from: from1 }))
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ applied: true, repeat: true, stretch: { activity: 'Development', from: from1 } })
    expect((await stretches(aliceId, session)).length).toBe(2)
  })

  it('a resend from a clock a minute ahead is the same stretch, not a second one', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0005'
    const ahead = new Date(Date.now() + 60_000).toISOString()
    const first = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, from: ahead }))
    expect(first.body).toMatchObject({ applied: true })
    const again = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, from: ahead }))
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ applied: true, repeat: true, stretch: { activity: 'Development' } })
    expect((await stretches(aliceId, session)).length).toBe(1)
    const changed = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: 'Review', from: ahead }))
    expect(changed.body).toMatchObject({ applied: true })
    expect((await stretches(aliceId, session)).length).toBe(2)
    const otherRepo = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: 'Review', repo: 'cd'.repeat(32), from: new Date(Date.now() + 30_000).toISOString() }))
    expect(otherRepo.body).not.toMatchObject({ repeat: true })
    expect((await stretches(aliceId, session)).length).toBe(3)
  })

  it('stores the repo fingerprint on the stretch and, once, on the session report', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0002'
    await t.client.unsafe(`INSERT INTO session_instance_report (claude_session_id, instance_id) VALUES ('${session}', '${instanceId}')`)
    const base = Date.now()
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: session, repo: FP, from: new Date(base - 120_000).toISOString() }))).status).toBe(200)
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: 'Review', repo: 'cd'.repeat(32), from: new Date(base - 60_000).toISOString() }))).status).toBe(200)
    expect((await stretches(aliceId, session)).map((r) => r.repo_fingerprint)).toEqual([FP, 'cd'.repeat(32)])
    const report = await t.client.unsafe(`SELECT repo_fingerprint FROM session_instance_report WHERE claude_session_id = '${session}' AND instance_id = '${instanceId}'`)
    expect(report[0]!.repo_fingerprint).toBe(FP)
  })

  it('records a session no instance reported (Copilot) with its fingerprint, and adds no second row for a session another instance reported', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const other = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const fresh = '9a1e0000-0000-4000-8000-0000000d0010'
    const reported = '9a1e0000-0000-4000-8000-0000000d0011'
    await t.client.unsafe(`INSERT INTO session_instance_report (claude_session_id, instance_id) VALUES ('${reported}', '${other}')`)
    const from = new Date(Date.now() - 60_000).toISOString()
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: fresh, repo: FP, from }))).status).toBe(200)
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: reported, repo: FP, from }))).status).toBe(200)
    const rows = await t.client.unsafe(`SELECT claude_session_id, instance_id::text AS instance_id, repo_fingerprint FROM session_instance_report WHERE claude_session_id IN ('${fresh}', '${reported}') ORDER BY claude_session_id`)
    expect(rows).toEqual([
      { claude_session_id: fresh, instance_id: instanceId, repo_fingerprint: FP },
      { claude_session_id: reported, instance_id: other, repo_fingerprint: null },
    ])
  })

  it('a detection stretch with no activity leaves the rows after it unclassified, and the rows before it as placed', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0012'
    const base = Date.now()
    await seedRow(aliceId, instanceId, session, new Date(base - 90_000))
    await seedRow(aliceId, instanceId, session, new Date(base - 30_000))
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: 'Testing', use_case: 'running tests', work_item: null, from: new Date(base - 120_000).toISOString() }))).body).toMatchObject({ applied: true, placed_rows: 2 })
    const cleared = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, activity: null, work_item: null, from: new Date(base - 60_000).toISOString() }))
    expect(cleared.body).toMatchObject({ applied: true, placed_rows: 1, stretch: { activity: null, use_case: null } })
    const rows = await t.client.unsafe(`SELECT activity, use_case FROM attribution_record WHERE claude_session_id = '${session}' ORDER BY ts_event`)
    expect(rows).toEqual([
      { activity: 'Testing', use_case: 'running tests' },
      { activity: null, use_case: null },
    ])
    expect((await call(postWork, 'POST', instanceId, token, { session_id: session, activity: null, source: 'person' })).status).toBe(400)
  })

  it('refuses a malformed fingerprint and any field outside the payload', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    expect((await call(postWork, 'POST', instanceId, token, detection({ repo: 'Insight/repo' }))).status).toBe(400)
    expect((await call(postWork, 'POST', instanceId, token, detection({ branch: 'feat/x' }))).status).toBe(400)
    expect((await call(postWork, 'POST', instanceId, token, detection({ command: 'git push' }))).status).toBe(400)
  })

  it('refuses a stretch older than 24 hours with a 400 and counts it by tool and UTC day, for detection only', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString()
    const count = async () => Number((await t.client.unsafe(`SELECT COALESCE(sum(count), 0)::int AS n FROM classification_late_drop WHERE tool = 'claude-code' AND day = (now() AT TIME ZONE 'UTC')::date`))[0]!.n)
    const before = await count()
    const late = await call(postWork, 'POST', instanceId, token, detection({ from: old }))
    expect(late.status).toBe(400)
    expect(await count()).toBe(before + 1)
    expect((await call(postWork, 'POST', instanceId, token, detection({ from: old }))).status).toBe(400)
    expect(await count()).toBe(before + 2)
    expect((await call(postWork, 'POST', instanceId, token, { ...detection({ from: old }), source: 'person' })).status).toBe(400)
    expect(await count()).toBe(before + 2)
  })

  it('does not count a late stretch the switch refused', async () => {
    await setSwitch(0, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const before = Number((await t.client.unsafe(`SELECT COALESCE(sum(count), 0)::int AS n FROM classification_late_drop`))[0]!.n)
    const res = await call(postWork, 'POST', instanceId, token, detection({ from: new Date(Date.now() - 25 * 3_600_000).toISOString() }))
    expect(res.body).toMatchObject({ applied: false, reason: 'source-off' })
    expect(Number((await t.client.unsafe(`SELECT COALESCE(sum(count), 0)::int AS n FROM classification_late_drop`))[0]!.n)).toBe(before)
  })

  it('a person tag is never replaced by a detection stretch', async () => {
    await setSwitch(1, 0)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0003'
    const base = Date.now()
    expect((await call(postWork, 'POST', instanceId, token, { session_id: session, activity: 'Review', source: 'person', from: new Date(base - 120_000).toISOString() })).body).toMatchObject({ applied: true })
    const res = await call(postWork, 'POST', instanceId, token, detection({ session_id: session, from: new Date(base - 60_000).toISOString() }))
    expect(res.body).toMatchObject({ applied: false, reason: 'overruled', current_source: 'person' })
  })

  it("another person's credential cannot write a stretch through this instance", async () => {
    await setSwitch(1, 0)
    const aliceInstance = await enrolInstance(aliceId)
    const session = '9a1e0000-0000-4000-8000-0000000d0004'
    const res = await call(postWork, 'POST', aliceInstance, await tokenFor(bobId), detection({ session_id: session }))
    expect(res.status).toBe(404)
    expect((await stretches(bobId, session)).length + (await stretches(aliceId, session)).length).toBe(0)
  })

  it('the organisation switch is on only from its date, in the settings and for /work', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const future = Math.floor(Date.now() / 1000) + 3 * 86_400
    await setSwitch(1, future)
    const pending = await call(getSettings, 'GET', instanceId, token)
    expect(pending.body).toMatchObject({ detection: { org_on: false, effective: false, on_from: new Date(future * 1000).toISOString() }, rules: [] })
    expect((await call(postWork, 'POST', instanceId, token, detection({ session_id: '9a1e0000-0000-4000-8000-0000000d0005' }))).body).toMatchObject({ applied: false, reason: 'source-off' })
    await setSwitch(1, Math.floor(Date.now() / 1000) - 60)
    expect((await call(getSettings, 'GET', instanceId, token)).body).toMatchObject({ detection: { org_on: true, effective: true } })
  })

  it('hands the organisation rules to the plugin with its settings, in order, only while the switch is on', async () => {
    await t.client.unsafe('DELETE FROM classification_rule')
    await t.client.unsafe(`
      INSERT INTO classification_rule (field, match_type, pattern, activity, use_case, sort_order) VALUES
        ('path', 'glob', 'docs/**', 'Review', NULL, 2),
        ('path', 'glob', 'migrations/**', 'Development', NULL, 1)`)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    await setSwitch(1, 0)
    const on = await call(getSettings, 'GET', instanceId, token)
    expect(on.body.rules).toEqual([
      { field: 'path', match_type: 'glob', pattern: 'migrations/**', activity: 'Development', use_case: null },
      { field: 'path', match_type: 'glob', pattern: 'docs/**', activity: 'Review', use_case: null },
    ])
    await setSwitch(0, 0)
    expect((await call(getSettings, 'GET', instanceId, token)).body.rules).toEqual([])
    await t.client.unsafe('DELETE FROM classification_rule')
  })

  it("leaves out a rule whose activity or use case the caller's region does not have", async () => {
    await t.client.unsafe('DELETE FROM classification_rule')
    const [other] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('wr-other', 'WR Other') RETURNING id::text AS id`
    await t.client`INSERT INTO activity_type (region_id, label) VALUES (${other!.id}::uuid, 'Elsewhere only')`
    await t.client.unsafe(`
      INSERT INTO classification_rule (field, match_type, pattern, activity, use_case, sort_order) VALUES
        ('path', 'glob', 'a/**', 'Elsewhere only', NULL, 1),
        ('path', 'glob', 'b/**', 'Development', 'No such use case', 2),
        ('path', 'glob', 'c/**', 'Development', NULL, 3)`)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    await setSwitch(1, 0)
    expect((await call(getSettings, 'GET', instanceId, token)).body.rules).toEqual([
      { field: 'path', match_type: 'glob', pattern: 'c/**', activity: 'Development', use_case: null },
    ])
    await t.client.unsafe('DELETE FROM classification_rule')
    await t.client`DELETE FROM activity_type WHERE region_id = ${other!.id}::uuid`
    await t.client`DELETE FROM region WHERE id = ${other!.id}::uuid`
  })
})
