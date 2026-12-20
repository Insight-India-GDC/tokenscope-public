// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import projectHandler from '../../../server/api/v1/me/projects/[code]/index.get'

const CLOCK = '2026-06-25T09:00:00Z'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let memberId = ''
let outsiderId = ''
let projectId = ''

interface Payload {
  copilot_surfaces: { surface: string; label: string; cost_usd: string }[] | null
}

function ev(teammateId: string, code: string) {
  const url = '/x?month=2026-06'
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code }, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', cookie: '' } } },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() { return false },
      },
    },
  }
  const session = { teammateId, email: 'cs@x.test', displayName: 'Cs', role: 'developer', regionId, orgPath: 'cs', issuedAt: new Date().toISOString() } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectHandler>[0]
}

const get = (teammateId: string, code: string) => projectHandler(ev(teammateId, code)) as unknown as Promise<Payload>

const row = (day: string, tool: string, surface: string, usd: number) =>
  t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, source, project_id, project_basis)
           VALUES (${memberId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${day}::date, ${tool}, ${surface}, ${usd}, 0, 'api-reconciled', ${projectId}::uuid, 'person-tag')`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'cs', displayName: 'Cs' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cs', code: 'cs', displayName: 'Cs', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mk = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  memberId = await mk('oid-cs-a', 'cs.a@x.test')
  outsiderId = await mk('oid-cs-b', 'cs.b@x.test')
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'CS-1', codeHash: 'h-cs-1', displayName: 'CS-1', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = p!.id
  await t.db.insert(schema.projectAssignment).values({
    projectId,
    teammateId: memberId,
    effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
  })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${memberId}::uuid`
})

describe('/me/projects/{code}: copilot_surfaces', () => {
  it('is null when the project has no code review or coding agent money', async () => {
    await row('2026-06-10', 'copilot-cli', 'interactive', 12)
    const p = await get(memberId, 'CS-1')
    expect(p.copilot_surfaces).toBeNull()
  })

  it('splits tagged Copilot money by surface, and the parts add back to the Copilot lane', async () => {
    await row('2026-06-10', 'copilot-cli', 'interactive', 12)
    await row('2026-06-10', 'copilot-cli', 'code-review', 3)
    await row('2026-06-11', 'copilot-agent', 'coding-agent', 5)
    const p = await get(memberId, 'CS-1')
    expect(p.copilot_surfaces).toEqual([
      { surface: 'interactive', label: 'CLI / IDE', cost_usd: '12.00' },
      { surface: 'code-review', label: 'Code review', cost_usd: '3.00' },
      { surface: 'coding-agent', label: 'Coding agent', cost_usd: '5.00' },
    ])
  })

  it('leaves the split out when a day is person-priced (App mode), so CLI / IDE never carries review or agent money', async () => {
    await row('2026-06-10', 'copilot-cli', 'interactive', 12)
    await row('2026-06-11', 'copilot-cli', 'interactive', 9)
    await row('2026-06-11', 'copilot-cli', 'code-review', 3)
    expect((await get(memberId, 'CS-1')).copilot_surfaces).not.toBeNull()
    await t.client`
      INSERT INTO reconciliation_record (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
        actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status, raw, surfaces)
      VALUES (${memberId}::uuid, 'github', 'ent-cs', '2026-06-10'::date, 'copilot_interactive', 'teammate', ${regionId}::uuid, ${orgUnitId}::uuid,
        1200, 'ai-credits', 12, 0, 0, 'indicative', 'untagged', 'proposed',
        ${JSON.stringify({ record: { used_cli: true, used_copilot_code_review_active: true } })}::jsonb, ARRAY['interactive', 'code-review'])`
    try {
      expect((await get(memberId, 'CS-1')).copilot_surfaces).toBeNull()
    } finally {
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${memberId}::uuid`
    }
  })

  it('leaves the split out on an App-mode day even when another enterprise has its own priced code-review row', async () => {
    await row('2026-06-10', 'copilot-cli', 'interactive', 12)
    await row('2026-06-10', 'copilot-cli', 'code-review', 3)
    const ledger = (enterprise: string, category: string, usd: number, raw: unknown, surfaces: string[]) => t.client`
      INSERT INTO reconciliation_record (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
        actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status, raw, surfaces)
      VALUES (${memberId}::uuid, 'github', ${enterprise}, '2026-06-10'::date, ${category}, 'teammate', ${regionId}::uuid, ${orgUnitId}::uuid,
        100, 'ai-credits', ${usd}, 0, 0, 'indicative', 'untagged', 'proposed', ${JSON.stringify(raw)}::jsonb, ${surfaces}::text[])`
    await ledger('ent-cs-app', 'copilot_interactive', 12, { record: { used_cli: true, used_copilot_code_review_active: true } }, ['interactive', 'code-review'])
    await ledger('ent-cs-pat', 'copilot_code_review', 3, { items: [] }, ['code-review'])
    try {
      expect((await get(memberId, 'CS-1')).copilot_surfaces).toBeNull()
    } finally {
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${memberId}::uuid`
    }
  })

  it('leaves the split out when an interactive-only App day sits beside priced agent money', async () => {
    await row('2026-06-10', 'copilot-cli', 'interactive', 12)
    await row('2026-06-11', 'copilot-agent', 'coding-agent', 4)
    await t.client`
      INSERT INTO reconciliation_record (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
        actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status, raw, surfaces)
      VALUES (${memberId}::uuid, 'github', 'ent-cs-app2', '2026-06-10'::date, 'copilot_interactive', 'teammate', ${regionId}::uuid, ${orgUnitId}::uuid,
        100, 'ai-credits', 12, 0, 0, 'indicative', 'untagged', 'proposed', ${JSON.stringify({ record: { used_cli: true } })}::jsonb, ${['interactive']}::text[])`
    try {
      expect((await get(memberId, 'CS-1')).copilot_surfaces).toBeNull()
    } finally {
      await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${memberId}::uuid`
    }
  })

  it('a non-member still gets 404', async () => {
    await expect(get(outsiderId, 'CS-1')).rejects.toMatchObject({ statusCode: 404 })
  })
})
