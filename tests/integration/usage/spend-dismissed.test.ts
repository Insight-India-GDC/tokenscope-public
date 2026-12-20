import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { completeProjectSpend, type SpendWindow } from '../../../server/usage/complete-spend'
import {
  spendByActivity,
  spendBySurface,
  spendByToolBasis,
  spendByProject,
  type SpendClock,
  type SpendQuery,
  type SpendRow,
} from '../../../server/usage/spend'

// why(invariant): a day the person said is not on a project (dismissed, basis person-none, no project) is in the lane as money on none; the side reads that cut a lane total by surface, kind of work or basis must leave it where the lane has it, and every total stays the lane's.
let t: TestDb
let regionId = ''
let orgUnitId = ''
let who = ''
let other = ''
let p1 = ''
let p2 = ''

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const iso = (day: string): string => `${day}T00:00:00.000Z`
const WIN: SpendWindow = { startIso: iso(d(30)), endIso: iso(d(0)) }
const CLOCK: SpendClock = { now: `${d(0)}T12:00:00.000Z`, today: d(0), settledThrough: d(2) }
const q = (scope: SpendQuery['scope']): SpendQuery => ({ scope, window: WIN, clock: CLOCK })
const byKey = (rows: SpendRow[]) => Object.fromEntries(rows.map((r) => [r.key, r.usd]))

async function row(teammateId: string, day: string, tool: string, surface: string, cost: string, o: { projectId?: string; basis?: string; dismissed?: boolean } = {}) {
  await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId, day, tool, surface, costUsd: cost, tokens: 0n,
    projectId: o.projectId ?? null, projectBasis: o.basis ?? null, dismissedAt: o.dismissed ? new Date() : null,
    dismissedCostUsd: o.dismissed ? cost : null, modelGapReason: 'provider-day-grain',
  })
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'dism', displayName: 'DISM' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'dism', code: 'dism-bu', displayName: 'DISM', unitType: 'bu', isCostOwningUnit: true }).returning()
  orgUnitId = ou!.id
  const person = async (k: string) => (await t.db.insert(schema.teammate).values({ entraOid: `oid-dm-${k}`, email: `${k}@dm.test`, regionId, orgUnitId }).returning())[0]!.id
  who = await person('who')
  other = await person('other')
  const project = async (code: string) => (await t.db.insert(schema.project).values({ code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning())[0]!.id
  p1 = await project('DISM-1')
  p2 = await project('DISM-2')
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`INSERT INTO usage_assignment (status, created_by, from_day) VALUES ('active', ${who}::uuid, ${d(40)}::date) RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${p1}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${who}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
  await row(who, d(25), 'copilot-cli', 'interactive', '10')
  await row(who, d(25), 'copilot-cli', 'code-review', '4', { basis: 'person-none', dismissed: true })
  await row(who, d(24), 'copilot-cli', 'interactive', '6')
  await row(who, d(24), 'copilot-cli', 'code-review', '3')
  await row(other, d(23), 'copilot-cli', 'interactive', '5', { projectId: p2, basis: 'person-tag' })
  await row(other, d(23), 'copilot-cli', 'code-review', '2', { basis: 'person-none', dismissed: true })
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

describe('a day the person said is not on a project stays out of every cut of a project', () => {
  it('the lane gives P1 the open days only: 10 + 6 + 3', async () => {
    const lane = await completeProjectSpend(t.db, WIN, { projectIds: [p1] })
    expect(lane.get(p1)!.costUsd).toBeCloseTo(19, 6)
    const { rows } = await spendByProject(t.db, q({ projectIds: [p1] }))
    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(19, 6)
  })
  it('the Review default moves only the open review row: review 3, none 16, total 19', async () => {
    const { rows } = await spendByActivity(t.db, q({ projectIds: [p1] }))
    const m = Object.fromEntries(rows.map((r) => [r.dims.activity ?? '__none', r.usd]))
    expect(m).toEqual({ review: 3, __none: 16 })
    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(19, 6)
  })
  it('the surface split counts the open review row only: interactive 16, review 3, nothing unsplit', async () => {
    const { rows } = await spendBySurface(t.db, q({ projectIds: [p1] }))
    expect(byKey(rows)).toEqual({ interactive: 16, 'code-review': 3 })
  })
  it('a person is read whole, and the lane has the dismissed money on none: surface 16 + 3 + the 4 dismissed', async () => {
    const { rows } = await spendBySurface(t.db, q({ teammateId: who }))
    expect(byKey(rows)).toEqual({ interactive: 16, 'code-review': 7 })
    const act = await spendByActivity(t.db, q({ teammateId: who }))
    expect(act.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(23, 6)
  })
  it('the tool basis of P2 holds the tag as a tag, and the dismissed money is nowhere in it', async () => {
    const { rows } = await spendByToolBasis(t.db, q({ projectIds: [p2] }))
    expect(rows).toEqual([{ tool: 'copilot-cli', basis: 'own-tag', costUsd: 5 }])
  })
})
