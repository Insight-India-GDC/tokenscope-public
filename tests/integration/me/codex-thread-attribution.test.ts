// @vitest-environment node
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { LocalCollectorReader } from '../../../server/azure/reader'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { completeOneProjectSpend } from '../../../server/usage/complete-spend'
import { lockOpenAiUsageDays, reconcileOpenAiClosedDays } from '../../../server/usage/openai-reconciliation'
import { sessionTagXactLock } from '../../../server/db/advisory-lock'
import { sweepStrayQuarantines } from '../../../server/usage/over-emission-detection'
import resolveFlag from '../../../server/api/v1/me/over-emission/[id]/resolve.post'
import sessionDetail from '../../../server/api/v1/me/sessions/[sid]/index.get'
import usageReport from '../../../server/api/v1/me/usage.get'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import { KV, encodeExportLogsServiceRequest } from '../../../plugin/scripts/otlp-logs.mjs'
import { sendCodexUsage } from '../../../codex-plugin/scripts/codex-emit.mjs'

let db: TestDb
const teammateId = randomUUID()
const instanceId = randomUUID()
const regionId = randomUUID()
const orgUnitId = randomUUID()
const projectId = randomUUID()
const projectHash = 'a'.repeat(64)
const projectCode = 'codex-thread-acceptance'
const threadId = randomUUID()
const firstDay = '2026-12-17'
const secondDay = '2026-12-18'
const workspace = randomUUID()
const connectionId = randomUUID()
const workspaceHash = createHash('sha256')
  .update('tokenscope:openai-workspace:' + workspace)
  .digest('hex')
const claudeInstanceId = randomUUID()
const claudeThreadId = randomUUID()
const claudeProjectId = randomUUID()
const claudeHash = 'b'.repeat(64)
const claudeCode = 'claude-thread-acceptance'
let collector: Awaited<ReturnType<typeof startCollector>>

async function startCollector() {
  const child = spawn(process.execPath, ['tools/fake-azure-monitor/server.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })
  const port = await Promise.race([
    once(lines, 'line').then(([line]) => /listening on :(\d+)$/.exec(line)?.[1]),
    exited.then(() => undefined),
  ])
  if (!port) throw new Error('Local OTLP collector did not start.')
  return {
    endpoint: `http://127.0.0.1:${port}`,
    async stop() {
      lines.close()
      child.kill()
      await exited
    },
  }
}

beforeAll(async () => {
  db = await startTestDb()
  vi.stubEnv('DATABASE_URL', db.url)
  vi.stubEnv('NUXT_SESSION_SECRET', randomUUID())
  vi.stubEnv('NUXT_HMAC_SESSION_KEY', randomUUID())
  const client = db.client
  await client`INSERT INTO region (id, code, display_name) VALUES (${regionId}, 'threadtest', 'Thread acceptance')`
  await client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${orgUnitId}, ${regionId}, 'threadtest.dev', 'threadtest-dev', 'Dev', 'bu', TRUE)`
  await client`INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
    VALUES (${teammateId}, 'oid-thread-acceptance', 'dev@thread.test', ${regionId}, ${orgUnitId})`
  await client`INSERT INTO project (id, code, code_hash, display_name, region_id, cost_owning_unit_id, type)
    VALUES (${projectId}, ${projectCode}, ${projectHash}, 'Codex thread acceptance', ${regionId}, ${orgUnitId}, 'billable')`
  await client`INSERT INTO project_assignment (project_id, teammate_id, effective)
    VALUES (${projectId}, ${teammateId}, '[2026-01-01,2099-01-01)'::tstzrange)`
  await client`INSERT INTO instance_attestation
    (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
    VALUES (${instanceId}, 'oid-thread-acceptance', ${teammateId}, 'codex', ${firstDay}::date,
      ${regionId}, ${orgUnitId}, ${orgUnitId}, 'unassigned')`
  await client`INSERT INTO project (id, code, code_hash, display_name, region_id, cost_owning_unit_id, type)
    VALUES (${claudeProjectId}, ${claudeCode}, ${claudeHash}, 'Claude acceptance', ${regionId}, ${orgUnitId}, 'billable')`
  await client`INSERT INTO project_assignment (project_id, teammate_id, effective)
    VALUES (${claudeProjectId}, ${teammateId}, '[2026-01-01,2099-01-01)'::tstzrange)`
  await client`INSERT INTO instance_attestation
    (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id, cost_owning_unit_id, attestation_state)
    VALUES (${claudeInstanceId}, 'oid-thread-acceptance', ${teammateId}, 'claude-code', ${firstDay}::date,
      ${regionId}, ${orgUnitId}, ${orgUnitId}, 'unassigned')`
  await client`INSERT INTO provider_enterprise (id, provider, external_id, display_name, openai_billing_plan, reconciliation_mode)
    VALUES (${connectionId}, 'openai', ${workspace}, 'Fixture workspace', 'enterprise-usd', 'reconciled')`
  collector = await startCollector()
}, 120_000)

afterAll(async () => {
  await collector?.stop()
  if (db) await stopTestDb(db)
  vi.unstubAllEnvs()
}, 30_000)

const session = {
  teammateId,
  email: 'dev@thread.test',
  displayName: 'Thread Dev',
  role: 'developer',
  regionId,
  orgPath: 'threadtest.dev',
} as Session

const detail = (sid: string) =>
  sessionDetail(routeEvent({ method: 'GET', params: { sid }, session }))

function myUsage(from: string, to: string) {
  const event = routeEvent({ method: 'GET', query: { from, to }, session })
  event.context.serverClock = resolveServerClock(new Date('2026-12-31T12:00:00Z'))
  return usageReport(event)
}

interface UsageInput {
  time: string
  source: string
  model: string
  thread?: string
  input?: number
  cacheRead?: number
  output?: number
  usdMicros?: number
  credits?: number
  costSource?: string
  previous?: string
  workspaceHash?: string
  accountClass?: 'personal'
  claudeUsd?: string
}

function usageLog(input: UsageInput) {
  return {
    timeUnixNano: String(BigInt(Date.parse(input.time)) * 1_000_000n),
    attributes: [
      KV('event.name', 'api_request'),
      KV('query_source', input.claudeUsd ? 'repl_main_thread' : 'codex-thread-usage'),
      KV('model', input.model),
      KV('session.id', input.thread ?? threadId),
      KV('request_id', input.source),
      KV('input_tokens', String(input.input ?? 0), 'intValue'),
      KV('output_tokens', String(input.output ?? 0), 'intValue'),
      KV('cache_read_tokens', String(input.cacheRead ?? 0), 'intValue'),
      ...(input.usdMicros === undefined
        ? []
        : [KV('tokenscope.codex.usd_micros', String(input.usdMicros), 'intValue')]),
      ...(input.costSource === undefined
        ? []
        : [KV('tokenscope.codex.cost_source', input.costSource)]),
      ...(input.credits === undefined
        ? []
        : [KV('tokenscope.codex.credit_micros', String(input.credits), 'intValue')]),
      ...(input.previous === undefined
        ? []
        : [KV('tokenscope.codex.previous_observed_at', input.previous)]),
      ...(input.workspaceHash === undefined
        ? []
        : [KV('tokenscope.openai_workspace_hash', input.workspaceHash)]),
      ...(input.accountClass === undefined
        ? []
        : [KV('tokenscope.codex.account_class', input.accountClass)]),
      ...(input.claudeUsd === undefined ? [] : [KV('cost_usd', input.claudeUsd)]),
    ],
  }
}

function envelope(
  logs: UsageInput[],
  owner = { id: instanceId, tool: 'codex', project: projectHash },
) {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            KV('tokenscope.instance_id', owner.id),
            KV('tool', owner.tool),
            KV('project.code_hash', owner.project),
          ],
        },
        scopeLogs: [{ scope: { name: 'tokenscope.codex' }, logRecords: logs.map(usageLog) }],
      },
    ],
  }
}

async function upload(wire: ReturnType<typeof envelope>) {
  const response = await fetch(`${collector.endpoint}/v1/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-protobuf' },
    body: new Uint8Array(encodeExportLogsServiceRequest(wire)),
  })
  expect(response.status).toBe(200)
  await response.body?.cancel()
}

function projectSpend(day: string, id = projectId) {
  const startIso = `${day}T00:00:00Z`
  const endIso = new Date(Date.parse(startIso) + 86_400_000).toISOString()
  return completeOneProjectSpend(db.db, id, { startIso, endIso })
}

const reader = () => new LocalCollectorReader(collector.endpoint)

async function seedManagedDay(day: string) {
  const providerUser = 'thread-acceptance-provider-user'
  await db.client`
    INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
    VALUES (${connectionId}, ${providerUser}, ${teammateId}, TRUE, now())
    ON CONFLICT DO NOTHING`
  await db.client`
    INSERT INTO openai_workspace_usage_day (connection_id, usage_day, billing_plan, pulled_at)
    VALUES (${connectionId}, ${day}, 'enterprise-usd', now())`
  await db.client`
    INSERT INTO openai_workspace_daily_usage (connection_id, usage_day, provider_user_id, client_id, cost_usd, total_tokens)
    VALUES (${connectionId}, ${day}, ${providerUser}, 'CODEX_CLI', 0.10, 20000)`
  await db.db.transaction((tx) => reconcileOpenAiClosedDays(tx, connectionId, [day]))
}

async function managedRemainder(day: string) {
  const [row] = await db.client`
    SELECT cost_usd::text AS usd, tokens::text
    FROM unaccounted_usage WHERE teammate_id = ${teammateId} AND day = ${day} AND tool = 'codex'`
  return row
}

it('attributes native Codex USD on each observation day without duplicating money, tokens or Claude usage', async () => {
  const native = {
    time: `${firstDay}T04:00:00Z`,
    previous: `${firstDay}T03:59:00Z`,
    costSource: 'native-usd',
    workspaceHash,
  }
  const first = envelope([
    {
      ...native,
      source: 'codex-thread-acceptance-1',
      model: 'codex-acceptance-no-rate',
      input: 16882,
      output: 5,
      usdMicros: 33814,
    },
  ])
  for (const expectedRows of [2, 0]) {
    await upload(first)
    expect(await runReadJoiner(db.db, reader(), { sessionIds: [instanceId] })).toMatchObject({
      attributionRowsWritten: expectedRows,
    })
    expect(await detail(threadId)).toMatchObject({
      project_code: projectCode,
      cost_usd: '0.03',
      tokens: 16887,
      codex_pricing: 'native-usd',
    })
    expect(await projectSpend(firstDay)).toMatchObject({
      costUsd: 0.033814,
      tokens: 16887,
      reconciledUsd: 0,
    })
  }
  await seedManagedDay(firstDay)
  expect(await managedRemainder(firstDay)).toEqual({ usd: '0.066186', tokens: '3113' })

  const claude = envelope(
    [
      {
        ...native,
        source: 'claude-acceptance',
        model: 'claude-sonnet-4-6',
        thread: claudeThreadId,
        output: 40,
        claudeUsd: '0.25',
        usdMicros: 999999,
      },
    ],
    { id: claudeInstanceId, tool: 'claude-code', project: claudeHash },
  )
  await upload(claude)
  expect(await runReadJoiner(db.db, reader(), { sessionIds: [claudeInstanceId] })).toMatchObject({
    attributionRowsWritten: 1,
  })
  expect(await detail(claudeThreadId)).toMatchObject({
    project_code: claudeCode,
    cost_usd: '0.25',
    tokens: 40,
  })
  expect(await projectSpend(firstDay, claudeProjectId)).toMatchObject({ costUsd: 0.25, tokens: 40 })

  const overnight = { ...native, time: `${secondDay}T00:01:00Z`, previous: `${firstDay}T23:55:00Z` }
  const next = envelope([
    {
      ...overnight,
      source: 'codex-thread-acceptance-2-a',
      model: 'model-a-acceptance',
      input: 20,
      cacheRead: 30,
      usdMicros: 0,
    },
    {
      ...overnight,
      source: 'codex-thread-acceptance-2-b',
      model: 'model-b-acceptance',
      output: 3,
      usdMicros: 0,
    },
    {
      ...overnight,
      source: 'codex-thread-acceptance-2-usd',
      model: 'codex-mixed-models',
      usdMicros: 1991,
    },
  ])
  for (const expectedRows of [4, 0]) {
    await upload(next)
    expect(
      await runReadJoiner(db.db, reader(), {
        sessionIds: [instanceId],
        now: new Date(`${secondDay}T00:05:00Z`),
      }),
    ).toMatchObject({
      attributionRowsWritten: expectedRows,
    })
    expect(await projectSpend(firstDay)).toMatchObject({ costUsd: 0.033814, tokens: 16887 })
    expect(await projectSpend(secondDay)).toMatchObject({
      costUsd: 0.001991,
      tokens: 53,
      reconciledUsd: 0,
    })
  }
  expect(await detail(threadId)).toMatchObject({
    project_code: projectCode,
    cost_usd: '0.04',
    tokens: 16940,
    codex_pricing: 'native-usd',
  })
  expect(await myUsage(firstDay, secondDay)).toMatchObject({
    codex: {
      source: 'otel-observed',
      reconciliation: 'pending',
      pricing: 'native-usd',
      tokens: 16940,
      attributed_usd: '0.04',
      estimated_usd: null,
    },
  })
  const evidence = await db.client`
    SELECT billing_lane, metadata->>'codex_coverage' AS coverage,
           EXTRACT(DAY FROM ts_event)::int AS day, SUM(tokens)::text AS tokens, SUM(cost_usd)::text AS usd
    FROM attribution_record WHERE instance_id = ${instanceId}::uuid
    GROUP BY 1,2,3 ORDER BY day`
  expect(evidence).toEqual([
    {
      billing_lane: 'provider-billed',
      coverage: 'same-day',
      day: 17,
      tokens: '16887',
      usd: '0.033814',
    },
    { billing_lane: 'unknown', coverage: 'uncertain', day: 18, tokens: '53', usd: '0.001991' },
  ])
  expect(await managedRemainder(firstDay)).toEqual({ usd: '0.000000', tokens: '0' })
})

it('attributes a late thread retry behind the same device watermark once', async () => {
  const lateThread = randomUUID()
  const later = {
    time: '2026-12-22T11:00:00Z',
    previous: '2026-12-22T10:59:00Z',
    source: 'codex-thread-newer-watermark',
    model: 'codex-acceptance-no-rate',
    thread: lateThread,
    output: 10,
    usdMicros: 31_000,
    costSource: 'native-usd',
  }
  await upload(envelope([later]))
  const opts = { sessionIds: [instanceId], now: new Date('2026-12-22T12:00:00Z') }
  await runReadJoiner(db.db, reader(), opts)
  const delayed = {
    ...later,
    time: '2026-12-22T10:00:00Z',
    previous: '2026-12-22T09:59:00Z',
    source: 'codex-thread-acknowledged-late',
    usdMicros: 15_000,
    output: 3,
  }
  for (const expectedRows of [1, 0]) {
    await upload(envelope([delayed]))
    expect(await runReadJoiner(db.db, reader(), opts)).toMatchObject({
      attributionRowsWritten: expectedRows,
    })
  }
  const [row] = await db.client`
    SELECT SUM(cost_usd)::text AS usd, SUM(tokens)::text AS tokens
    FROM attribution_record WHERE claude_session_id = ${lateThread}
  `
  expect(row).toEqual({ usd: '0.046000', tokens: '13' })
})

it('retains invalid-bound and overlapping intervals as unpriced even when a dated rate card exists', async () => {
  const model = 'codex-bound-validation-fixture'
  const rate = randomUUID()
  const unpriced = randomUUID()
  const valid = randomUUID()
  const held = randomUUID()
  await seedManagedDay('2026-12-21')
  await db.client`INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version)
    VALUES (${rate}::uuid, 'openai:codex', '[2026-12-22,2026-12-24)'::tstzrange, 'list', '{}'::jsonb, 1)`
  await db.client`INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model)
    VALUES (${rate}::uuid, 'output', 100, 1, ${model})`
  const invalid = {
    time: '2026-12-23T12:00:00Z',
    source: 'codex-invalid-old-observation',
    model,
    thread: unpriced,
    output: 40,
    usdMicros: 900_000,
    costSource: 'native-usd',
    previous: '2024-01-01T00:00:00Z',
    workspaceHash,
  }
  await upload(
    envelope([
      invalid,
      {
        ...invalid,
        source: 'codex-valid-bounded-rate-observation',
        thread: valid,
        previous: '2026-12-23T11:59:00Z',
        usdMicros: undefined,
        costSource: undefined,
      },
      {
        ...invalid,
        source: 'codex-overlapping-price-observation',
        thread: held,
        previous: '2026-12-23T11:59:00Z',
        usdMicros: undefined,
        costSource: 'overlap-held',
      },
    ]),
  )
  await runReadJoiner(db.db, reader(), {
    sessionIds: [instanceId],
    now: new Date('2026-12-24T00:00:00Z'),
  })
  expect(await detail(unpriced)).toMatchObject({
    tokens: 40,
    cost_usd: '0.00',
    codex_pricing: 'rate-unavailable',
  })
  expect(await detail(valid)).toMatchObject({
    tokens: 40,
    cost_usd: '0.40',
    codex_pricing: 'estimated',
  })
  expect(await detail(held)).toMatchObject({
    tokens: 40,
    cost_usd: '0.00',
    codex_pricing: 'rate-unavailable',
  })
  expect(await managedRemainder('2026-12-21')).toEqual({ usd: '0.100000', tokens: '20000' })
})

it('keeps a cost-only estimate and OpenAI credits distinct without inferring account scope', async () => {
  const auth = createServer(async (request, response) => {
    const drained = once(request, 'end')
    request.resume()
    await drained
    const token = randomUUID()
    response.setHeader('Content-Type', 'application/json')
    response.end(
      JSON.stringify(
        request.url?.endsWith('/bearer')
          ? { Authorization: `Bearer ${token}` }
          : { access_token: token },
      ),
    )
  })
  auth.listen(0, '127.0.0.1')
  await once(auth, 'listening')
  try {
    const address = auth.address()
    if (!address || typeof address === 'string')
      throw new Error('Local OAuth fixture did not start.')
    const origin = `http://127.0.0.1:${address.port}`
    const unknownAccountThread = randomUUID()
    await seedManagedDay('2026-12-19')
    expect(await managedRemainder('2026-12-19')).toEqual({ usd: '0.100000', tokens: '20000' })
    const observation = {
      threadId: unknownAccountThread,
      model: 'codex-acceptance-no-rate',
      projectCodeHash: projectHash,
      requestId: 'codex-' + 'a'.repeat(64),
      timeUnixNano: String(BigInt(Date.parse('2026-12-19T04:00:00Z')) * 1_000_000n),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      threadObservation: {
        previousObservedAt: '2026-12-19T03:59:00Z',
        usdMicros: 10500,
        costSource: 'estimated-usd',
        creditMicros: 314159,
      },
    }
    const store = {
      version: 2,
      tool: 'codex',
      instance_id: instanceId,
      oauth_client_id: randomUUID(),
      oauth_refresh_token: randomUUID(),
      oauth_token_endpoint: origin + '/api/v1/oauth/token',
      bearer_endpoint: origin + '/api/v1/instances/' + instanceId + '/bearer',
      logs_endpoint: collector.endpoint + '/v1/logs',
      logs_protocol: 'http/protobuf',
      otel_resource_attributes: 'tokenscope.instance_id=' + instanceId + ',tool=codex',
    }
    for (const expectedRows of [1, 0]) {
      expect(await sendCodexUsage([observation], { store })).toBe(1)
      expect(
        await runReadJoiner(db.db, reader(), {
          sessionIds: [instanceId],
          now: new Date('2026-12-20T12:00:00Z'),
        }),
      ).toMatchObject({
        attributionRowsWritten: expectedRows,
      })
    }
    expect(await detail(unknownAccountThread)).toMatchObject({
      project_code: projectCode,
      cost_usd: '0.01',
      tokens: 0,
      codex_pricing: 'estimated-usd',
    })
    expect(await projectSpend('2026-12-19')).toMatchObject({
      costUsd: 0.0105,
      tokens: 0,
      reconciledUsd: 0,
    })
    const [row] = await db.client`
      SELECT billing_lane, metadata->>'openai_credit_micros' AS credits
      FROM attribution_record WHERE claude_session_id = ${unknownAccountThread}`
    expect(row).toEqual({ billing_lane: 'unknown', credits: '314159' })
    expect(await managedRemainder('2026-12-19')).toEqual({ usd: '0.000000', tokens: '0' })
  } finally {
    await new Promise<void>((resolve, reject) => {
      auth.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

it('keeps independently supplied personal usage outside the managed comparator', async () => {
  const personalThread = randomUUID()
  const day = '2026-12-25'
  await seedManagedDay(day)
  await upload(
    envelope([
      {
        time: `${day}T04:00:00Z`,
        previous: `${day}T03:59:00Z`,
        source: 'codex-personal-account-compatibility',
        model: 'codex-acceptance-no-rate',
        thread: personalThread,
        usdMicros: 10500,
        costSource: 'estimated-usd',
        accountClass: 'personal',
      },
    ]),
  )
  expect(
    await runReadJoiner(db.db, reader(), {
      sessionIds: [instanceId],
      now: new Date('2026-12-26T12:00:00Z'),
    }),
  ).toMatchObject({ attributionRowsWritten: 1 })
  const [row] = await db.client`
    SELECT billing_lane FROM attribution_record WHERE claude_session_id = ${personalThread}`
  expect(row).toEqual({ billing_lane: 'self-billed' })
  expect(await managedRemainder(day)).toEqual({ usd: '0.100000', tokens: '20000' })
})

it('retains valid tokens without trusting unassigned project or partial native price evidence', async () => {
  const unassignedHash = 'c'.repeat(64)
  await db.client`
    INSERT INTO project (code, code_hash, display_name, region_id, cost_owning_unit_id, type)
    VALUES ('no-acceptance-membership', ${unassignedHash}, 'Unassigned', ${regionId}, ${orgUnitId}, 'billable')`
  const unassignedThread = randomUUID()
  await upload(
    envelope(
      [
        {
          time: '2026-12-20T04:00:00Z',
          previous: '2026-12-20T03:59:00Z',
          source: 'codex-thread-incomplete-cost-fixture',
          model: 'codex-acceptance-no-rate',
          thread: unassignedThread,
          usdMicros: 990_000,
          output: 12,
        },
      ],
      { id: instanceId, tool: 'codex', project: unassignedHash },
    ),
  )
  expect(await runReadJoiner(db.db, reader(), { sessionIds: [instanceId] })).toMatchObject({
    attributionRowsWritten: 1,
  })
  expect(await detail(unassignedThread)).toMatchObject({
    project_code: null,
    cost_usd: '0.00',
    tokens: 12,
    codex_pricing: 'rate-unavailable',
  })
  const [row] = await db.client`
    SELECT project_id, billing_lane, metadata->>'codex_cost_source' AS source
    FROM attribution_record WHERE claude_session_id = ${unassignedThread}`
  expect(row).toEqual({ project_id: null, billing_lane: 'unknown', source: null })
})

it('refreshes both UTC remainders when quarantining and releasing a cross-midnight Codex observation', async () => {
  const priorDay = '2026-12-26'
  const flagDay = '2026-12-27'
  const strayDay = '2026-12-28'
  const arrivingPriorDay = '2026-12-29'
  const arrivingDay = '2026-12-30'
  const conversationId = randomUUID()
  const flagId = randomUUID()
  const held = { usd: '0.000000', tokens: '0' }
  const restored = { usd: '0.100000', tokens: '20000' }
  await seedManagedDay(priorDay)
  await seedManagedDay(flagDay)
  await upload(envelope([{
    time: `${flagDay}T00:01:00Z`, previous: `${priorDay}T23:55:00Z`, thread: conversationId,
    source: 'codex-thread-overnight-flag', model: 'codex-acceptance-no-rate', output: 41,
    usdMicros: 7900, costSource: 'native-usd', workspaceHash,
  }]))
  await runReadJoiner(db.db, reader(), { sessionIds: [instanceId], now: new Date(`${strayDay}T12:00:00Z`) })
  expect(await managedRemainder(priorDay)).toEqual(held)
  expect(await managedRemainder(flagDay)).toEqual(held)

  await db.client`
    INSERT INTO over_emission (id, teammate_id, region_id, day, tool, otel_usd, api_usd, over_usd, state)
    VALUES (${flagId}, ${teammateId}, ${regionId}, ${flagDay}, 'codex', 75, 0.1, 74.9, 'open')`
  await expect(resolveFlag(routeEvent({
    method: 'POST', params: { id: flagId }, session,
    body: { action: 'quarantine', conversation_id: conversationId },
  }))).resolves.toEqual({ id: flagId, state: 'quarantined' })
  expect.soft(await managedRemainder(priorDay)).toEqual(restored)
  expect(await managedRemainder(flagDay)).toEqual(restored)

  await db.db.transaction((tx) => reconcileOpenAiClosedDays(tx, connectionId, [priorDay, flagDay]))
  await upload(envelope([{
    time: `${strayDay}T13:00:00Z`, previous: `${strayDay}T12:55:00Z`, thread: conversationId,
    source: 'codex-thread-overnight-stray', model: 'codex-acceptance-no-rate', output: 4,
    usdMicros: 400, costSource: 'estimated-usd', accountClass: 'personal',
  }]))
  await runReadJoiner(db.db, reader(), { sessionIds: [instanceId], now: new Date(`${strayDay}T14:00:00Z`) })
  await seedManagedDay(arrivingPriorDay)
  await upload(envelope([{
    time: `${arrivingDay}T00:01:00Z`, previous: `${arrivingPriorDay}T23:55:00Z`, thread: conversationId,
    source: 'codex-thread-overnight-concurrent', model: 'codex-acceptance-no-rate', output: 12,
    usdMicros: 500, costSource: 'native-usd', workspaceHash,
  }]))
  const { sweep } = await db.db.transaction(async (tx) => {
    await tx.execute(sessionTagXactLock(conversationId, teammateId))
    await lockOpenAiUsageDays(tx, [priorDay])
    const sweep = sweepStrayQuarantines(db.db)
    await vi.waitFor(async () => {
      const [waiting] = await db.client`SELECT COUNT(*)::int AS count FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND database =
          (SELECT oid FROM pg_database WHERE datname = current_database())`
      expect(waiting?.count).toBe(1)
    })
    await runReadJoiner(tx, reader(), { sessionIds: [instanceId], now: new Date('2026-12-31T12:00:00Z') })
    return { sweep }
  })
  expect(await sweep).toEqual({ lifted: 1 })
  expect.soft(await managedRemainder(priorDay)).toEqual(held)
  expect(await managedRemainder(flagDay)).toEqual(held)
  expect(await managedRemainder(arrivingPriorDay)).toEqual(held)
  const [flag] = await db.client`SELECT state FROM over_emission WHERE id = ${flagId}`
  expect(flag).toEqual({ state: 'escalated' })
})
