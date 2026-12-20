// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { fillSessionRepo } from '../../../server/work/session-repo'
import { githubRepoFingerprint } from '../../../shared/projects/repo-fingerprint'

let t: TestDb
const INSTANCES: string[] = []
let MATE = ''
const FP = githubRepoFingerprint('acme/race-repo')

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'sr-r', displayName: 'SR R' }).returning()
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: r!.id, path: 'sr.svc', code: 'sr-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  const [m] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-sr-dev', email: 'sr-dev@x.test', role: 'developer', regionId: r!.id, orgUnitId: o!.id })
    .returning()
  MATE = m!.id
  for (let i = 0; i < 2; i++) {
    const inst = randomUUID()
    INSTANCES.push(inst)
    await t.client.unsafe(`
      INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
      VALUES ('${inst}','oid-${inst}','sr@x.test','${m!.id}','copilot-cli','tok-${inst}', now(), '${r!.id}','${o!.id}','unassigned')`)
  }
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('recording a session from two instances at once', () => {
  it('leaves one report per session, whichever instance wins', async () => {
    const sessions = Array.from({ length: 25 }, () => randomUUID())
    await Promise.all(
      sessions.flatMap((s) => INSTANCES.map((inst) => fillSessionRepo(t.db as never, MATE, inst, s, FP))),
    )
    const rows = await t.client<{ claude_session_id: string; n: number }[]>`
      SELECT claude_session_id, COUNT(*)::int AS n FROM session_instance_report
       WHERE claude_session_id = ANY(${sessions}) GROUP BY claude_session_id`
    expect(rows).toHaveLength(sessions.length)
    expect(rows.every((r) => r.n === 1)).toBe(true)
  })
})
