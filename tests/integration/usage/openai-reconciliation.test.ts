// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../../../drizzle/schema'
import assign from '../../../server/api/v1/me/unaccounted/[id]/assign.post'
import resolveFlag from '../../../server/api/v1/me/over-emission/[id]/resolve.post'
import untagged from '../../../server/api/v1/me/sessions/untagged.get'
import { getMyUsage } from '../../../server/utils/me-queries'
import { sweepStrayQuarantines } from '../../../server/usage/over-emission-detection'
import {
  persistOpenAiWorkspaceSlice,
  type WorkspaceConfig,
} from '../../../server/reconciliation/openai/workspace-slice'
import {
  reconcileOpenAiClosedDays,
  refreshOpenAiRemainders,
} from '../../../server/usage/openai-reconciliation'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { runUsageReconciliation } from '../../../server/workers/usage-reconciliation'
import type { TelemetryReader } from '../../../server/azure/reader'
import { injectTestSession, type Session } from '../../helpers/auth'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'

const nativeUsdWorkspace = '9a1e0000-0000-4000-8000-000000000021'
const nativeCreditWorkspace = '9a1e0000-0000-4000-8000-000000000022'
const usdEmail = 'openai-usd@example.test'
const creditsEmail = 'openai-credits@example.test'
const sharedProviderUser = 'provider-user-fixture'
const dayMs = 86_400_000
const utcDay = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * dayMs).toISOString().slice(0, 10)
let t: TestDb
let regionId: string
let orgUnitId: string
let usdTeammate: string
let creditsTeammate: string
let projectId: string
let usdConnection: WorkspaceConfig
let creditConnection: WorkspaceConfig
let pullAt = Date.now()

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'openai-rec', displayName: 'OpenAI test' })
    .returning()
  regionId = region!.id
  const [unit] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'openai_rec',
      code: 'openai-rec-bu',
      displayName: 'OpenAI test BU',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  orgUnitId = unit!.id
  const [usd, credits] = await t.db
    .insert(schema.teammate)
    .values([
      { entraOid: randomUUID(), email: usdEmail, regionId, orgUnitId, signedInAt: new Date() },
      { entraOid: randomUUID(), email: creditsEmail, regionId, orgUnitId, signedInAt: new Date() },
    ])
    .returning()
  usdTeammate = usd!.id
  creditsTeammate = credits!.id
  const [project] = await t.db
    .insert(schema.project)
    .values({
      code: 'OPENAI-REC',
      codeHash: 'openai-reconciliation-fixture',
      displayName: 'OpenAI test project',
      type: 'billable',
      regionId,
      costOwningUnitId: orgUnitId,
    })
    .returning()
  projectId = project!.id
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
    VALUES (${projectId}::uuid, ${usdTeammate}::uuid, tstzrange(now() - interval '1 month', NULL)),
           (${projectId}::uuid, ${creditsTeammate}::uuid, tstzrange(now() - interval '1 month', NULL))`
  async function workspace(externalId: string, billingPlan: WorkspaceConfig['billingPlan']) {
    const [connection] = await t.db
      .insert(schema.providerEnterprise)
      .values({
        provider: 'openai',
        externalId,
        displayName: billingPlan,
        reconciliationMode: 'reconciled',
        openaiBillingPlan: billingPlan,
      })
      .returning({ id: schema.providerEnterprise.id })
    return { id: connection!.id, externalId, credentialSecretName: null, billingPlan }
  }
  usdConnection = await workspace(nativeUsdWorkspace, 'enterprise-usd')
  creditConnection = await workspace(nativeCreditWorkspace, 'enterprise-credits')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

function event(teammateId: string, id?: string) {
  const method = id ? 'POST' : 'GET'
  const url = id ? `/api/v1/me/unaccounted/${id}/assign` : '/api/v1/me/sessions/untagged'
  const headers = {
    host: 'localhost:3450',
    origin: 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const request = {
    method,
    path: url,
    context: { params: { id } },
    node: {
      req: {
        method,
        url,
        body: id ? { project_id: projectId } : undefined,
        socket: { remoteAddress: '127.0.0.1' },
        headers,
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(name: string) {
          return this._headers[name.toLowerCase()]
        },
        setHeader(name: string, value: string | string[]) {
          this._headers[name.toLowerCase()] = value
        },
        removeHeader(name: string) {
          this._headers[name.toLowerCase()] = ''
        },
        appendHeader(name: string, value: string | string[]) {
          this._headers[name.toLowerCase()] = value
        },
        headersSent: false,
      },
    },
  }
  const session: Session = {
    teammateId,
    email: teammateId === usdTeammate ? usdEmail : creditsEmail,
    displayName: 'OpenAI test user',
    role: 'developer',
    regionId,
    orgPath: 'openai_rec',
  }
  const authEvent = request as unknown as Parameters<typeof injectTestSession>[0]
  injectTestSession(authEvent, session)
  return authEvent
}

async function reportDay(
  connection: WorkspaceConfig,
  day: string,
  amount: number | null,
  tokens: number,
  providerUserId = sharedProviderUser,
  rosterEmail?: string | null,
) {
  const email =
    rosterEmail === undefined
      ? connection.billingPlan === 'enterprise-usd'
        ? usdEmail
        : creditsEmail
      : rosterEmail
  const totals = {
    chats: 1,
    messages: 3,
    credits: connection.billingPlan === 'enterprise-credits' ? amount : null,
    cost_usd: connection.billingPlan === 'enterprise-usd' ? amount : null,
    estimated_cost_usd: connection.billingPlan === 'enterprise-credits' ? 999 : null,
    text_total_tokens: tokens,
  }
  const start = Date.parse(day) / 1_000
  const row = {
    object: 'workspace.usage.result' as const,
    start_time: start,
    end_time: start + dayMs / 1_000,
    actor: null,
    totals,
    clients: [{ ...totals, client_id: 'CODEX_CLI' }],
  }
  const outcome = await persistOpenAiWorkspaceSlice(
    t.db,
    {
      days: [day],
      connection,
      pulledAt: new Date((pullAt += 1_000)),
      roster: [{ object: 'workspace.user', id: providerUserId, email }],
      userRows: [{ ...row, user_id: providerUserId }],
      workspaceRows: [{ ...row, user_id: null }],
    },
    reconcileOpenAiClosedDays,
  )
  expect(outcome.daysWritten).toBe(1)
  return outcome
}

async function viewRows(teammateId: string, day: string) {
  const rows = await t.client<
    {
      project_id: string | null
      usage_provenance: string
      usd: string
      credits: string | null
      tokens: string
    }[]
  >`
    SELECT project_id::text, usage_provenance, sum(cost_usd)::text AS usd, sum(credits)::text AS credits,
           sum(tokens)::text AS tokens
    FROM v_complete_usage
    WHERE teammate_id = ${teammateId}::uuid AND tool = 'codex'
      AND (ts_event AT TIME ZONE 'UTC')::date = ${day}::date
    GROUP BY project_id, usage_provenance ORDER BY usage_provenance
  `
  return rows.map((row) => ({
    project: row.project_id,
    provenance: row.usage_provenance,
    usd: Number(row.usd),
    credits: row.credits === null ? null : Number(row.credits),
    tokens: Number(row.tokens),
  }))
}

async function addLocal(
  day: string,
  billingLane: 'provider-billed' | 'self-billed' | 'unknown',
  workspace: string | null,
  usd: string,
  tokens: bigint,
  workspaceEvidence?: string,
  conversationId = `fixture-${randomUUID()}`,
) {
  const instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: randomUUID(),
    teammateId: usdTeammate,
    regionId,
    orgUnitId,
    projectCodeHash: 'openai-reconciliation-fixture',
    tool: 'codex',
    tsStart: new Date(`${day}T00:00:00.000Z`),
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: conversationId,
    tool: 'codex',
    model: 'gpt-5.6',
    sourceRunId: randomUUID(),
    tokenType: 'output',
    billingLane,
    emittingOrgId: workspace,
    metadata: workspaceEvidence
      ? {
          openai_workspace_hash: createHash('sha256')
            .update(`tokenscope:openai-workspace:${workspaceEvidence}`)
            .digest('hex'),
        }
      : undefined,
    teammateId: usdTeammate,
    regionId,
    orgUnitId,
    projectId,
    costUsd: usd,
    tokens,
    fidelityTier: 'tier-2',
    costBasis: 'estimated',
    tsEvent: new Date(`${day}T12:00:00.000Z`),
  })
  return conversationId
}

describe('OpenAI closed-day attribution', () => {
  it('preserves historical attribution and holds new facts after a positively verified roster conflict', async () => {
    const historicalDay = utcDay(5)
    const unobservedOlderDay = utcDay(6)
    const newlyReportedDay = utcDay(4)
    const providerUserId = 'persistent-conflict-fixture'
    await reportDay(usdConnection, historicalDay, 11, 50, providerUserId)
    const original = (await untagged(event(usdTeammate))).unaccounted.find(
      (row) => row.day === historicalDay,
    )
    await assign(event(usdTeammate, original!.id))

    await expect(
      reportDay(usdConnection, historicalDay, 22, 100, providerUserId, creditsEmail),
    ).resolves.toMatchObject({ identityConflicts: 1 })
    expect(await viewRows(usdTeammate, historicalDay)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 11, credits: null, tokens: 50 },
    ])
    expect(await viewRows(creditsTeammate, historicalDay)).toEqual([])

    await reportDay(usdConnection, newlyReportedDay, 13, 60, providerUserId, creditsEmail)
    await reportDay(usdConnection, unobservedOlderDay, 7, 30, providerUserId, null)
    for (const date of [unobservedOlderDay, newlyReportedDay]) {
      expect(await viewRows(usdTeammate, date)).toEqual([])
      expect(await viewRows(creditsTeammate, date)).toEqual([])
    }
    const [mapping] =
      await t.client`SELECT teammate_id::text, identity_conflict FROM openai_workspace_user
      WHERE connection_id = ${usdConnection.id}::uuid AND provider_user_id = ${providerUserId}`
    expect(mapping).toEqual({ teammate_id: usdTeammate, identity_conflict: true })
    const facts = await t.client`SELECT usage_day::text, cost_usd::text, identity_held
      FROM openai_workspace_daily_usage WHERE connection_id = ${usdConnection.id}::uuid
        AND provider_user_id = ${providerUserId}
      ORDER BY usage_day`
    expect(facts).toEqual([
      { usage_day: unobservedOlderDay, cost_usd: '7', identity_held: true },
      { usage_day: historicalDay, cost_usd: '11', identity_held: false },
      { usage_day: newlyReportedDay, cost_usd: '13', identity_held: true },
    ])
  })

  it('tags provider-only token usage without fabricating USD or credits, and requests a rollup refresh', async () => {
    const day = utcDay(3)
    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${usdTeammate}::uuid`
    await reportDay(usdConnection, day, null, 275)
    const queued = await t.client`
      SELECT teammate_id::text FROM usage_rollup_refresh WHERE teammate_id = ${usdTeammate}::uuid
    `
    expect(queued).toEqual([{ teammate_id: usdTeammate }])
    const pending = (await untagged(event(usdTeammate))).unaccounted.find((row) => row.day === day)
    expect(pending).toMatchObject({ tool: 'codex', day })
    expect(Number(pending!.cost_usd)).toBe(0)
    expect(Number(pending!.tokens)).toBe(275)
    expect(pending!.openai_credits).toBeUndefined()
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: null, provenance: 'api-reconciled', usd: 0, credits: null, tokens: 275 },
    ])

    await assign(event(usdTeammate, pending!.id))
    expect(
      (await untagged(event(usdTeammate))).unaccounted.find((row) => row.day === day),
    ).toBeUndefined()
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 0, credits: null, tokens: 275 },
    ])
  })

  it('assigns API-only native USD and credits, preserves source and refreshes the same assigned record in one workspace', async () => {
    const day = utcDay(1)
    await reportDay(usdConnection, day, 25, 100)
    await reportDay(creditConnection, day, 32, 150)

    const usdRows = (await untagged(event(usdTeammate))).unaccounted
    const creditRows = (await untagged(event(creditsTeammate))).unaccounted
    expect(usdRows).toHaveLength(1)
    expect(creditRows).toHaveLength(1)
    const [usdRow] = usdRows
    const [creditRow] = creditRows
    expect(usdRow).toMatchObject({ tool: 'codex', day })
    expect(Number(usdRow!.cost_usd)).toBe(25)
    expect(creditRow).toMatchObject({ tool: 'codex', day })
    expect(Number(creditRow!.cost_usd)).toBe(0)
    expect(Number(creditRow!.openai_credits)).toBe(32)
    await expect(assign(event(creditsTeammate, usdRow!.id))).rejects.toMatchObject({
      statusCode: 404,
    })
    await assign(event(usdTeammate, usdRow!.id))
    await assign(event(creditsTeammate, creditRow!.id))

    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 25, credits: null, tokens: 100 },
    ])
    expect(await viewRows(creditsTeammate, day)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 0, credits: 32, tokens: 150 },
    ])

    await reportDay(usdConnection, day, 27, 110)
    const [refreshed] = await t.client`SELECT id::text, project_id::text, tagged_by::text
      FROM unaccounted_usage WHERE teammate_id = ${usdTeammate}::uuid AND day = ${day}::date`
    expect(refreshed).toMatchObject({
      id: usdRow!.id,
      project_id: projectId,
      tagged_by: usdTeammate,
    })
    expect((await untagged(event(usdTeammate))).unaccounted).toEqual([])
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 27, credits: null, tokens: 110 },
    ])
    expect(await viewRows(creditsTeammate, day)).toEqual([
      { project: projectId, provenance: 'api-reconciled', usd: 0, credits: 32, tokens: 150 },
    ])
  })

  it('deducts only local usage proven to belong to the workspace and holds residuals when ownership is unknown', async () => {
    const day = utcDay(2)
    await addLocal(day, 'unknown', null, '4', 40n, nativeUsdWorkspace)
    await addLocal(day, 'unknown', null, '7', 70n, nativeCreditWorkspace)
    await addLocal(day, 'self-billed', null, '3', 30n)
    await reportDay(usdConnection, day, 10, 100)
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: null, provenance: 'api-reconciled', usd: 6, credits: null, tokens: 60 },
      { project: projectId, provenance: 'otel-emitted', usd: 14, credits: null, tokens: 140 },
    ])
    const [corroborated] = await t.client`
      SELECT billing_lane, emitting_org_id FROM attribution_record
       WHERE teammate_id = ${usdTeammate}::uuid AND emitting_org_id = ${nativeUsdWorkspace}
    `
    expect(corroborated).toEqual({
      billing_lane: 'provider-billed',
      emitting_org_id: nativeUsdWorkspace,
    })

    await addLocal(day, 'unknown', null, '2', 20n)
    await reportDay(usdConnection, day, 12, 120)
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: projectId, provenance: 'otel-emitted', usd: 16, credits: null, tokens: 160 },
    ])
    expect(
      (await untagged(event(usdTeammate))).unaccounted.find((row) => row.day === day),
    ).toBeUndefined()
  })

  it.each(['before the joiner starts', 'during the telemetry read'])(
    'recomputes an older Codex day when the first provider pull commits %s',
    async (pullTiming) => {
      const duringRead = pullTiming === 'during the telemetry read'
      const day = utcDay(duringRead ? 16 : 14)
      const externalId = duringRead ? randomUUID() : nativeUsdWorkspace
      if (!duringRead) await reportDay(usdConnection, day, null, 100)
      const instanceId = randomUUID()
      await t.db.insert(schema.instanceAttestation).values({
        instanceId,
        principalOid: randomUUID(),
        teammateId: usdTeammate,
        regionId,
        orgUnitId,
        projectCodeHash: 'openai-reconciliation-fixture',
        tool: 'codex',
        tsStart: new Date(`${day}T00:00:00.000Z`),
        attestationState: 'unassigned',
      })
      const telemetry = {
        getSessionUsage: async () => {
          if (duringRead) {
            const [connection] = await t.db.insert(schema.providerEnterprise).values({
              provider: 'openai',
              externalId,
              displayName: 'Concurrent workspace',
              reconciliationMode: 'reconciled',
              openaiBillingPlan: 'enterprise-usd',
            }).returning({ id: schema.providerEnterprise.id })
            await reportDay({
              id: connection!.id, externalId, billingPlan: 'enterprise-usd', credentialSecretName: null,
            }, day, null, 100)
          }
          expect(await viewRows(usdTeammate, day)).toEqual([
            { project: null, provenance: 'api-reconciled', usd: 0, credits: null, tokens: 100 },
          ])
          return [{
            model: 'gpt-5.6',
            tokenType: 'cache-write',
            tokens: 8,
            tsEvent: `${day}T12:00:00.000Z`,
            claudeSessionId: randomUUID(),
            sourceRunId: randomUUID(),
            projectCodeHash: 'openai-reconciliation-fixture',
            openaiWorkspaceHash: createHash('sha256')
              .update(`tokenscope:openai-workspace:${externalId}`)
              .digest('hex'),
          }]
        },
      } as unknown as TelemetryReader
      const result = await runReadJoiner(t.db, telemetry, { sessionIds: [instanceId] })
      expect(result.attributionRowsWritten).toBe(1)
      const identity = await t.client`
        SELECT billing_lane, emitting_org_id FROM attribution_record WHERE instance_id = ${instanceId}::uuid`
      expect.soft(identity).toEqual([{ billing_lane: 'provider-billed', emitting_org_id: externalId }])
      expect(await viewRows(usdTeammate, day)).toEqual([
        { project: null, provenance: 'api-reconciled', usd: 0, credits: null, tokens: 92 },
        { project: projectId, provenance: 'otel-emitted', usd: 0, credits: null, tokens: 8 },
      ])
    },
  )

  it('keeps unassigned and assigned Codex remainders when the ordinary reconciliation worker runs', async () => {
    const waitingDay = utcDay(12)
    const assignedDay = utcDay(13)
    await reportDay(usdConnection, waitingDay, 34, 42)
    await reportDay(usdConnection, assignedDay, 21, 24)
    const pending = (await untagged(event(usdTeammate))).unaccounted
    const waiting = pending.find((row) => row.day === waitingDay)!
    const assigned = pending.find((row) => row.day === assignedDay)!
    await assign(event(usdTeammate, assigned.id))

    await runUsageReconciliation(t.db)

    const after = (await untagged(event(usdTeammate))).unaccounted
    expect.soft(after.find((row) => row.day === waitingDay)).toMatchObject({ id: waiting.id })
    expect(after.find((row) => row.day === assignedDay)).toBeUndefined()
    expect
      .soft(await viewRows(usdTeammate, waitingDay))
      .toEqual([
        { project: null, provenance: 'api-reconciled', usd: 34, credits: null, tokens: 42 },
      ])
    expect
      .soft(await viewRows(usdTeammate, assignedDay))
      .toEqual([
        { project: projectId, provenance: 'api-reconciled', usd: 21, credits: null, tokens: 24 },
      ])
    const [row] = await t.client`SELECT id::text, project_id::text, tagged_by::text
      FROM unaccounted_usage WHERE id = ${assigned.id}::uuid`
    expect(row).toMatchObject({ id: assigned.id, project_id: projectId, tagged_by: usdTeammate })
  })

  it('reconciles retained usage when a roster-only pull establishes the teammate mapping', async () => {
    const historicalDay = utcDay(11)
    const providerUserId = 'late-roster-fixture'
    await reportDay(usdConnection, historicalDay, 19, 150, providerUserId, 'unmapped@example.test')
    expect(await viewRows(usdTeammate, historicalDay)).toEqual([])

    await expect(persistOpenAiWorkspaceSlice(t.db, {
      connection: usdConnection,
      days: [utcDay(2)],
      pulledAt: new Date((pullAt += 1_000)),
      roster: [{ object: 'workspace.user', id: providerUserId, email: usdEmail }],
      userRows: [],
      workspaceRows: [],
    }, reconcileOpenAiClosedDays)).resolves.toMatchObject({ daysWritten: 0 })

    const pending = (await untagged(event(usdTeammate))).unaccounted.find((row) => row.day === historicalDay)
    expect(pending).toMatchObject({ tool: 'codex' })
    expect(Number(pending?.cost_usd)).toBe(19)
  })

  it('refreshes an older provider remainder and excludes quarantined telemetry from the Codex summary', async () => {
    const day = utcDay(8)
    const conversationId = await addLocal(day, 'provider-billed', nativeUsdWorkspace, '6', 40n, nativeUsdWorkspace)
    await reportDay(usdConnection, day, 10, 100)
    expect((await viewRows(usdTeammate, day)).find((row) => row.provenance === 'api-reconciled')?.usd).toBe(4)

    const [flag] = await t.client<{ id: string }[]>`
      INSERT INTO over_emission (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, reason)
      VALUES (${usdTeammate}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${day}::date,
              'codex', 6, 1, 5, 'api-uncorroborated') RETURNING id::text`
    const request = routeEvent({
      method: 'POST',
      session: { teammateId: usdTeammate, email: usdEmail, displayName: 'OpenAI test user', role: 'developer', regionId, orgPath: 'openai_rec' },
      params: { id: flag!.id },
      body: { action: 'quarantine', conversation_id: conversationId },
    })
    await expect(resolveFlag(request)).resolves.toMatchObject({ state: 'quarantined' })

    const startIso = `${day}T00:00:00.000Z`
    const endIso = new Date(Date.parse(startIso) + dayMs).toISOString()
    const summary = await getMyUsage(t.db, usdTeammate, new Date(startIso), null, { startIso, endIso })
    expect.soft(summary.codex).toBeUndefined()
    expect.soft(summary.codex_provider).toMatchObject({ tokens: 100 })
    expect(Number(summary.codex_provider?.cost_usd)).toBe(10)

    await addLocal(utcDay(7), 'provider-billed', nativeUsdWorkspace, '1', 5n, nativeUsdWorkspace, conversationId)
    await expect(sweepStrayQuarantines(t.db)).resolves.toEqual({ lifted: 1 })
    expect((await viewRows(usdTeammate, day)).find((row) => row.provenance === 'api-reconciled')?.usd).toBe(4)
  })

  it('excludes a paused workspace while keeping the same teammate’s active workspace usage', async () => {
    const day = utcDay(15)
    await reportDay(usdConnection, day, 19, 100)
    await reportDay(creditConnection, day, 22, 200, 'another-workspace-user', usdEmail)
    await t.db.transaction(async (tx) => {
      await tx
        .update(schema.providerEnterprise)
        .set({ reconciliationMode: 'indicative' })
        .where(eq(schema.providerEnterprise.id, usdConnection.id))
      await refreshOpenAiRemainders(tx, [day])
    })
    expect(await viewRows(usdTeammate, day)).toEqual([
      { project: null, provenance: 'api-reconciled', usd: 0, credits: 22, tokens: 200 },
    ])
  })
})
