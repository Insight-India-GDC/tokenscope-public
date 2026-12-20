// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'
import { loadWorkInstructions } from '../../../server/utils/mcp'
import { ASSISTANT_WORK_INSTRUCTIONS } from '../../../server/mcp/work-tools'
import { connectDirect } from '../../helpers/mcp-rpc'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string
let instanceId: string

const SESSION = '9a1e0000-0000-4000-8000-0000000c5e77'
const TAG = 'tokenscope.read tokenscope.tag'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'sw-r', displayName: 'SW R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'sw.svc', code: 'sw-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'sw-oid', email: 'sw@x.test', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  teammateId = tm!.id
  instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','sw-oid','sw@x.test','${teammateId}','claude-code','tok-${instanceId}', now(), '${regionId}','${ouId}','unassigned')`)
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: SESSION, teammateId, projectId: null, regionId, orgUnitId: ouId,
    costOwningUnitId: null, tool: 'claude-code', model: 'claude-sonnet-4-6', tokenType: 'output', tokens: 1000n,
    costUsd: '1.00', rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2', costBasis: 'telemetry-only',
    tsEvent: new Date(Date.now() - 60_000), activity: 'Telemetry',
  } as never)
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function bearer(scope: string): BearerTeammate {
  return {
    teammateId, email: 'sw@x.test', displayName: 'SW', role: 'developer', regionId, orgPath: 'sw.svc',
    scope, instanceId: null, clientId: null,
  }
}

const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text
const isErr = (res: unknown) => (res as { isError?: boolean }).isError === true

describe('MCP set_work', () => {
  it('is listed, and refused without the tokenscope.tag scope', async () => {
    const client = await connectDirect(t.db as never, bearer('tokenscope.read'))
    expect((await client.listTools()).tools.map((x) => x.name)).toContain('set_work')
    const res = await client.callTool({ name: 'set_work', arguments: { session_id: SESSION, activity: 'Review', source: 'orchestrator' } })
    expect(isErr(res)).toBe(true)
    expect(text(res)).toContain('tokenscope.tag')
    await client.close()
  })

  it('sets a stretch and places the rows already written', async () => {
    const client = await connectDirect(t.db as never, bearer(TAG))
    const res = await client.callTool({
      name: 'set_work',
      arguments: { session_id: SESSION, activity: 'Review', work_item: 'widgets#1566', use_case: 'PR review', source: 'orchestrator', from: new Date(Date.now() - 120_000).toISOString() },
    })
    expect(isErr(res)).toBe(false)
    expect(JSON.parse(text(res))).toMatchObject({ applied: true, placed_rows: 1, stretch: { activity: 'Review', use_case: 'PR review' } })
    await client.close()
  })

  it('answers an unknown activity as an error that names the valid ones', async () => {
    const client = await connectDirect(t.db as never, bearer(TAG))
    const res = await client.callTool({ name: 'set_work', arguments: { session_id: SESSION, activity: 'Basket weaving', source: 'person' } })
    expect(isErr(res)).toBe(true)
    expect(text(res)).toContain('Development')
    await client.close()
  })

  it('list_activity_types carries each activity with its use cases', async () => {
    const client = await connectDirect(t.db as never, bearer(TAG))
    const body = JSON.parse(text(await client.callTool({ name: 'list_activity_types', arguments: {} }))) as {
      activity_types: Array<{ label: string; use_cases: string[] }>
    }
    expect(body.activity_types.find((a) => a.label === 'Development')?.use_cases).toContain('bug fix')
    await client.close()
  })
})

describe('server instructions', () => {
  it('ask for set_work only when the assistant source is effective for the teammate and they may tag', async () => {
    expect(await loadWorkInstructions(bearer(TAG), t.db as never)).toBeUndefined()
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.assistant_source' AND scope_type = 'platform'`)
    expect(await loadWorkInstructions(bearer(TAG), t.db as never)).toBe(ASSISTANT_WORK_INSTRUCTIONS)
    expect(await loadWorkInstructions(bearer('tokenscope.read'), t.db as never)).toBeUndefined()
    await t.client.unsafe(`INSERT INTO work_source_preference (teammate_id, assistant_off) VALUES ('${teammateId}', TRUE)`)
    expect(await loadWorkInstructions(bearer(TAG), t.db as never)).toBeUndefined()
    await t.client.unsafe(`UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.assistant_source'`)
  })

  it('tell the model to call only alongside another tool call', () => {
    expect(ASSISTANT_WORK_INSTRUCTIONS).toMatch(/ONLY in the same turn as another tool call/)
    expect(ASSISTANT_WORK_INSTRUCTIONS).toContain("source 'assistant'")
  })
})
