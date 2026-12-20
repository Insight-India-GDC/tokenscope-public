// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { setWorkTx } from '../../../server/work/set-work'
import { loadSessionActivityVocabulary } from '../../../server/utils/activity-vocabulary'
import { fetchSplitAxis } from '../../../server/reporting/engine/split-axis'
import { kindOfWork } from '../../../server/ai-budget/usage-lane'
import type { SetWorkBody } from '../../../shared/work/stretch'

let t: TestDb
let regionId: string
let aliceId: string
let presetId: string
let onPreset: string
let offPreset: string

const NOW = new Date('2026-12-12T14:00:00Z')

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ap-r', displayName: 'AP R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ap.svc', code: 'ap-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'ap-alice', email: 'ap-alice@x.test', role: 'developer', regionId, orgUnitId: o!.id })
    .returning()
  aliceId = tm!.id
  const [preset] = await t.client.unsafe<{ id: string }[]>(`SELECT id::text AS id FROM activity_preset WHERE key = 'software-delivery'`)
  presetId = preset!.id
  const mk = async (code: string, activityPresetId: string | null) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash: `h-${code}`, displayName: code, type: 'internal', regionId, costOwningUnitId: o!.id, activityPresetId })
      .returning()
    return p!.id
  }
  onPreset = await mk('AP-ON', presetId)
  offPreset = await mk('AP-OFF', null)
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const assign = (session: string, projectId: string) =>
  t.db.insert(schema.sessionAssignment).values({ claudeSessionId: session, teammateId: aliceId, projectId })

const call = (body: Partial<SetWorkBody> & { session_id: string; source: SetWorkBody['source'] }) =>
  t.db.transaction((tx) =>
    setWorkTx(tx as never, { teammateId: aliceId, regionId }, body as SetWorkBody, { actorSystem: 'test-preset', now: NOW }),
  )

describe('the Software delivery preset', () => {
  it('is seeded with nine tags, each rolling up to a standard activity', async () => {
    const rows = await t.client.unsafe<{ label: string; rolls: string }[]>(
      `SELECT i.label, lower(at.label) AS rolls FROM activity_preset_item i JOIN activity_type at ON at.id = i.rolls_up_to
        WHERE i.preset_id = '${presetId}' ORDER BY i.sort_order`,
    )
    expect(rows.map((r) => r.label)).toEqual(['Design', 'Development', 'Bug Fix', 'Review', 'Testing', 'Release', 'Operations', 'Coordination', 'Rework'])
    expect(Object.fromEntries(rows.map((r) => [r.label, r.rolls]))).toMatchObject({
      'Bug Fix': 'development',
      Operations: 'support and operations',
      Rework: 'rework',
    })
  })

  it('adds the preset tags to the vocabulary of a session on that budget only', async () => {
    await assign('ap-voc-on', onPreset)
    await assign('ap-voc-off', offPreset)
    const exec = t.db as never
    const on = await loadSessionActivityVocabulary(exec, regionId, aliceId, 'ap-voc-on')
    const off = await loadSessionActivityVocabulary(exec, regionId, aliceId, 'ap-voc-off')
    expect(on.vocab.get('bug fix')).toBe('Bug Fix')
    expect(on.rollUps.get('bug fix')).toBe('Development')
    expect(off.vocab.has('bug fix')).toBe(false)
  })

  it('finds the preset of a session bound by its folder, which has usage rows on the budget but no tag', async () => {
    const instanceId = '9a1e0000-0000-4000-8000-000000001217'
    const [o] = await t.client.unsafe<{ id: string }[]>(`SELECT org_unit_id::text AS id FROM teammate WHERE id = '${aliceId}'`)
    await t.client.unsafe(`
      INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
      VALUES ('${instanceId}','ap-alice','ap-alice@x.test','${aliceId}','claude-code','tok-${instanceId}', now(), '${regionId}','${o!.id}','unassigned')`)
    const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
    await t.db.insert(schema.attributionRecord).values({
      instanceId, claudeSessionId: 'ap-bound', teammateId: aliceId, projectId: onPreset, regionId, orgUnitId: o!.id,
      costOwningUnitId: null, tool: 'claude-code', model: 'claude-sonnet-5-5', tokenType: 'output', tokens: 1000n,
      costUsd: '1.00', rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2', costBasis: 'telemetry-only',
      tsEvent: new Date('2026-12-12T13:00:00Z'), projectBasis: 'repo-claim',
    } as never)
    const bound = await loadSessionActivityVocabulary(t.db as never, regionId, aliceId, 'ap-bound')
    expect(bound.vocab.get('bug fix')).toBe('Bug Fix')
  })

  it('set_work accepts a preset tag on a budget with the preset and refuses it elsewhere', async () => {
    await assign('ap-sw-on', onPreset)
    await assign('ap-sw-off', offPreset)
    const ok = await call({ session_id: 'ap-sw-on', activity: 'bug fix', use_case: 'bug fix', source: 'orchestrator' })
    expect(ok).toMatchObject({ applied: true, stretch: { activity: 'Bug Fix', use_case: 'bug fix' } })
    await expect(call({ session_id: 'ap-sw-off', activity: 'Bug Fix', source: 'orchestrator' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(call({ session_id: 'ap-sw-none', activity: 'Bug Fix', source: 'orchestrator' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('set_work at session start, before any usage row, finds the preset through the folder binding it sends', async () => {
    const repo = '1217'.repeat(16)
    await t.client.unsafe(`INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, effective_from, repo_fingerprint, source)
      VALUES ('github', 'ap/bound', '${onPreset}', '2026-12-01T00:00:00Z', '${repo}', 'manual')`)
    const ok = await call({ session_id: 'ap-start', activity: 'Bug Fix', source: 'orchestrator', repo })
    expect(ok).toMatchObject({ applied: true, stretch: { activity: 'Bug Fix' } })
  })

  it('a session the person put on no budget takes no preset tag, whatever its folder is bound to', async () => {
    const repo = '1220'.repeat(16)
    await t.client.unsafe(`INSERT INTO repo_project_map (repo_provider, repo_full_name, project_id, effective_from, repo_fingerprint, source)
      VALUES ('github', 'ap/unbudgeted', '${onPreset}', '2026-12-01T00:00:00Z', '${repo}', 'manual')`)
    await t.db.insert(schema.sessionAssignment).values({ claudeSessionId: 'ap-none', teammateId: aliceId, projectId: null, noProject: true })
    await expect(call({ session_id: 'ap-none', activity: 'Bug Fix', source: 'orchestrator', repo })).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('roll-up in a report that adds budgets together', () => {
  it('counts Bug Fix on the preset budget as Development, and leaves the same text on another budget alone', async () => {
    const from = sql`(SELECT * FROM (VALUES
        (${onPreset}::uuid, 'Bug Fix', 2.0::numeric), (${onPreset}::uuid, 'Development', 3.0::numeric),
        (${onPreset}::uuid, 'Operations', 1.0::numeric), (${offPreset}::uuid, 'Bug Fix', 4.0::numeric),
        (${offPreset}::uuid, 'Development', 5.0::numeric)
      ) AS v(project_id, activity, cost_usd)) AS u`
    const res = await t.db.transaction((tx) => fetchSplitAxis(tx as never, 'activity', from, sql`TRUE`))
    const by = Object.fromEntries(res.rows.map((r) => [r.key, r.usd]))
    expect(by).toEqual({ development: 10, 'support and operations': 1, 'bug fix': 4 })
    expect(res.headlineUsd).toBe(15)
  })

  it('the AI budget page counts kinds of work the same way', async () => {
    await t.client.unsafe(`INSERT INTO usage_rollup_daily (day, teammate_id, tool, usage_provenance, cost_usd, tokens, record_count, project_id, activity)
      VALUES ('2026-11-03', '${aliceId}', 'claude-code', 'otel', 2, 0, 1, '${onPreset}', 'Bug Fix'),
             ('2026-11-03', '${aliceId}', 'claude-code', 'otel', 3, 0, 1, '${onPreset}', 'development'),
             ('2026-11-04', '${aliceId}', 'claude-code', 'otel', 4, 0, 1, '${offPreset}', 'Bug Fix')`)
    const k = await t.db.transaction((tx) => kindOfWork(tx as never, '2026-11'))
    expect(Object.fromEntries(k.rows.map((r) => [r.label, r.usd]))).toEqual({ development: 5, 'Bug Fix': 4 })
  })
})
