// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import rawHandler from '../../../server/api/v1/me/home.get'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { resolveServerClock } from '../../../shared/reports/clock'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import { createRequestTimingStore, requestTimingStorage, type RequestTimingStore } from '../../../server/observability/request-timing'

const copy = vi.hoisted(() => ({ refuse: false, reads: [] as boolean[] }))

// why(invariant): each live arm's relation is recorded as it is picked, so the test sees which readers read the copy; refusing hands the gates back as a failed DO block does.
vi.mock('../../../server/usage/me-live-copy', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../server/usage/me-live-copy')>()
  return {
    ...real,
    liveRows: (...a: Parameters<typeof real.liveRows>) => {
      copy.reads.push(real.liveCopyRows(...a) !== null)
      return real.liveRows(...a)
    },
    withLiveCopy: (...a: Parameters<typeof real.withLiveCopy>) =>
      copy.refuse ? Promise.resolve([...a[2]]) : real.withLiveCopy(...a),
  }
})

let t: TestDb
let ids: KnownOutcomeIds

const handler = rawHandler as unknown as (event: unknown) => Promise<Record<string, unknown>>

function ev(session: Session) {
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: {}, serverClock: resolveServerClock(KO_NOW) },
    node: {
      req: {
        method: 'GET',
        url: '/x',
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const alice = (): Session =>
  ({
    teammateId: ids.alice,
    email: 'alice@known.test',
    displayName: 'Alice',
    role: 'developer',
    regionId: ids.regionApac,
    orgPath: 'apac',
    issuedAt: KO_NOW.toISOString(),
  }) as unknown as Session

function figures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(figures)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/_minutes_ago$/.test(k) || k === 'generated_at' || k === 'attribution_stall') continue
      out[k] = figures(v)
    }
    return out
  }
  return value
}

async function home(): Promise<{ body: Record<string, unknown>; store: RequestTimingStore }> {
  const store = createRequestTimingStore()
  const body = await requestTimingStorage.run(store, () => handler(ev(alice())))
  return { body, store }
}

const copyNote = (store: RequestTimingStore) => store.notes?.find((n) => n.name === 'live-copy')?.label
const declaredUsd = (body: Record<string, unknown>) =>
  Number((body.disclosure as { declared_personal_usage_usd: string }).declared_personal_usage_usd)

const MONTH = { startIso: '2026-05-01T00:00:00.000Z', endIso: KO_NOW.toISOString() }
const gateOpen = async () => (await resolveRollupGate(t.db, MONTH, KO_NOW.toISOString(), ids.alice)) !== null
const openRun = () => t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  const inst = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  for (const [at, cost] of [
    ['2026-05-15T09:00:00Z', 7],
    ['2026-05-15T03:00:00Z', 2],
    ['2026-05-14T09:00:00Z', 11],
    ['2026-05-04T09:00:00Z', 5],
    ['2026-05-04T15:00:00Z', 3],
  ] as const) {
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
         claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1',
              'estimated', ${at}::timestamptz, ${'conv-home-copy-' + at})`
  }
  await t.client`INSERT INTO personal_subscription_declaration
      (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
    VALUES (${ids.alice}::uuid, 'claude-code', 'max', 200, '2026-05-04T12:00:00Z'::timestamptz)`
  await buildUsageRollup(t.db)
  await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${KO_NOW.toISOString().slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await openRun()
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(() => {
  copy.refuse = false
  copy.reads = []
})

describe("GET /me/home reads today's rows from one live copy", () => {
  it('with the gate open, Home makes one copy and every gated reader reads it, declared-personal usage included', async () => {
    expect(await gateOpen(), 'the gate must be OPEN, or there is no live arm to copy').toBe(true)
    const { body, store } = await home()
    expect(copyNote(store)).toBe('on')
    expect(store.phases?.filter((p) => p.name === 'u-live-copy')).toHaveLength(1)
    expect(copy.reads.length, 'buckets, tool gaps and declared-personal usage each pick a live relation').toBeGreaterThanOrEqual(3)
    expect(copy.reads.every(Boolean), 'every live arm on Home reads the copy').toBe(true)
    expect(declaredUsd(body), 'the declaration claims today\'s row, or the copy proves nothing for it').toBeGreaterThan(0)
  })

  it('answers exactly what the view answers: the same gate with the copy refused gives the same figures', async () => {
    expect(await gateOpen()).toBe(true)
    const viaCopy = await home()
    expect(copyNote(viaCopy.store)).toBe('on')
    copy.reads = []
    copy.refuse = true
    const viaView = await home()
    expect(copyNote(viaView.store)).toBeUndefined()
    expect(copy.reads.length).toBeGreaterThanOrEqual(3)
    expect(copy.reads.some(Boolean), 'with no copy every live arm reads the view').toBe(false)
    expect(figures(viaCopy.body)).toEqual(figures(viaView.body))
    expect(declaredUsd(viaCopy.body)).toBeGreaterThan(0)
  })

  it('with the gate shut, Home makes no copy and reads the whole month live with the same figures', async () => {
    expect(await gateOpen()).toBe(true)
    const viaCopy = await home()
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    try {
      expect(await gateOpen(), 'without a recent run the gate must shut').toBe(false)
      copy.reads = []
      const live = await home()
      expect(copyNote(live.store)).toBeUndefined()
      expect(copy.reads).toEqual([])
      expect(figures(viaCopy.body)).toEqual(figures(live.body))
    } finally {
      await openRun()
    }
  })
})
