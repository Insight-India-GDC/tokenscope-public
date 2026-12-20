// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import driversHandler from '../../../server/api/v1/reports/region/drivers.get'
import behaviourHandler from '../../../server/api/v1/reports/region/behaviour.get'
import regionHandler from '../../../server/api/v1/reports/region/index.get'
import { resetReportCache } from '../../../server/reporting/report-cache'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let regionE = ''
let ouE = ''
const tm: Record<'a' | 'c' | 'n' | 'e', string> = { a: '', c: '', n: '', e: '' }
const proj: Record<'p1' | 'p2', string> = { p1: '', p2: '' }
const INSTANCE = randomUUID()

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const D = { billed: d(25), fallback: d(24), otel: d(22), nfr: d(19), eBilled: d(18) }
const QUERY = `from=${d(30)}&to=${d(1)}`

async function person(key: string, region: string, unit: string): Promise<string> {
  const [r] = await t.db.insert(schema.teammate).values({ entraOid: `oid-rg-${key}`, email: `${key}@rg.test`, regionId: region, orgUnitId: unit }).returning()
  return r!.id
}
async function recon(teammateId: string, day: string, category: string, usdAmount: string, licenseOrg = 'org-rg') {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId, provider: 'github', enterpriseRef: 'ent-rg', licenseOrg, periodDate: day, category,
    scope: 'teammate', regionId, orgUnitId, actualQty: '100', actualUnitType: 'ai-credits', actualUsd: usdAmount,
    otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative', indicativeReason: 'copilot-pre-billing',
    disposition: 'untagged', status: 'proposed', raw: null, surfaces: null,
  })
}
async function fill(teammateId: string, region: string, unit: string, day: string, tool: string, surface: string, cost: string, o: { projectId?: string; reason?: string; children?: Array<[string, string, bigint]> } = {}) {
  const [row] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId: region, orgUnitId: unit, day, tool, surface, costUsd: cost, tokens: 0n,
    projectId: o.projectId ?? null, projectBasis: o.projectId ? 'person-tag' : null, modelGapReason: o.reason ?? null,
  }).returning()
  for (const [model, c, tok] of o.children ?? []) {
    await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: row!.id, model, costUsd: c, tokens: tok })
  }
}
async function otel(teammateId: string, day: string, model: string, cost: string, tokens: bigint) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId, projectId: proj.p1, regionId, orgUnitId,
    costOwningUnitId: orgUnitId, tool: 'claude-code', model, tokenType: 'output', tokens, costUsd: cost,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${day}T12:00:00.000Z`), sourceRunId: randomUUID(),
  })
}
async function providerFact(o: { provider: string; teammate: string; region: string; unit: string; day: string; model: string | null; costUsd?: number; requests?: number; contextWindow?: string | null; costType?: string }) {
  await t.client`INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, context_window, cost_usd, requests, region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES ('test-source', ${o.provider}, ${o.teammate}::uuid, ${o.day}::date, ${o.provider === 'github' ? 'copilot-cli' : 'claude-code'}, ${o.model},
      ${o.costUsd != null ? (o.costType ?? 'tokens') : null}, ${o.contextWindow ?? null}, ${o.costUsd ?? null}, ${o.requests ?? null},
      ${o.region}::uuid, ${o.unit}::uuid, ${o.unit}::uuid, 'ingest-snapshot')`
}

const sess = (teammateId: string): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role: 'platform-admin', regionId, orgPath: 'rg', issuedAt: new Date().toISOString() }) as unknown as Session

const ev = (session: Session, query: string) => {
  const url = `/x?${query}`
  const resHeaders: Record<string, unknown> = {}
  const e = {
    method: 'GET', path: url, context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', origin: 'http://localhost:3450' } } },
      res: {
        _headers: resHeaders, statusCode: 200,
        getHeader: (n: string) => resHeaders[String(n).toLowerCase()],
        setHeader: (n: string, v: unknown) => { resHeaders[String(n).toLowerCase()] = v },
        removeHeader: (n: string) => Reflect.deleteProperty(resHeaders, String(n).toLowerCase()),
        appendHeader() {}, get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof driversHandler>[0]
}

interface Row { key: string; label: string; usd: number; sharePct: number; note?: string; gap_reason?: string; provenanceBreakdown?: Array<{ provenance: string; usd: number }>; spendClass: string; indicativeReason?: string }
interface Arm {
  provider: string; kind: string; unit: string; bandedSpendUsd: number; unbandedSpendUsd: number; unbandedNote: string | null
  bands: Array<{ band: string; spendUsd: number }>
  contextWindow: { bands: Array<{ band: string; spendUsd: number }>; unbandedSpendUsd: number } | null
}
interface Report { headlineUsd: number; rows: Row[]; kpis: { genuineUsd: number }; exposure: { providers: Arm[] } }

let admin = ''
const call = async (handler: (e: never) => unknown, query: string): Promise<Report> => {
  resetReportCache()
  return JSON.parse(JSON.stringify(await handler(ev(sess(admin), query) as never))) as Report
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'rg', displayName: 'RG' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'rg', code: 'rg-bu', displayName: 'RG', unitType: 'bu', isCostOwningUnit: true }).returning()
  orgUnitId = ou!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'rge', displayName: 'RGE' }).returning()
  regionE = r2!.id
  const [ou2] = await t.db.insert(schema.orgUnit).values({ regionId: regionE, path: 'rge', code: 'rge-bu', displayName: 'RGE', unitType: 'bu', isCostOwningUnit: true }).returning()
  ouE = ou2!.id
  for (const k of ['a', 'c', 'n'] as const) tm[k] = await person(k, regionId, orgUnitId)
  tm.e = await person('e', regionE, ouE)
  admin = tm.a
  await grantReportAccess(t.client, admin)
  const mkProject = async (code: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    return p!.id
  }
  proj.p1 = await mkProject('RG-1')
  proj.p2 = await mkProject('RG-2')
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-rg-a', teammateId: tm.a, projectCodeHash: 'h-rg-1', rawProjectCode: 'RG-1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId, orgUnitId, costOwningUnitId: orgUnitId,
  })

  await recon(tm.a, D.billed, 'copilot_interactive', '20')
  await recon(tm.a, D.billed, 'copilot_code_review', '7')
  await fill(tm.a, regionId, orgUnitId, D.billed, 'copilot-cli', 'interactive', '20', { projectId: proj.p1, children: [['GPT-6.1 Terra', '12', 1200n], ['Claude Sonnet 5.5', '8', 800n]] })
  await fill(tm.a, regionId, orgUnitId, D.billed, 'copilot-cli', 'code-review', '7', { projectId: proj.p1, children: [['GPT-6.1 Terra', '4', 400n], ['Code Review model', '3', 300n]] })
  for (const [s, m, c] of [['interactive', 'GPT-6.1 Terra', 12], ['interactive', 'Claude Sonnet 5.5', 8], ['code-review', 'GPT-6.1 Terra', 4], ['code-review', 'Code Review model', 3]] as const) {
    await providerFact({ provider: 'github', teammate: tm.a, region: regionId, unit: orgUnitId, day: D.billed, model: m, costUsd: c, costType: `ai-credits-billed:${s}` })
  }
  await providerFact({ provider: 'github', teammate: tm.a, region: regionId, unit: orgUnitId, day: D.billed, model: 'GPT-6.1 Terra', requests: 30 })
  await providerFact({ provider: 'github', teammate: tm.a, region: regionId, unit: orgUnitId, day: D.billed, model: 'Claude Sonnet 5.5', requests: 10 })
  await recon(tm.a, D.fallback, 'copilot_interactive', '10')
  await fill(tm.a, regionId, orgUnitId, D.fallback, 'copilot-cli', 'interactive', '10', { projectId: proj.p1, reason: 'provider-day-grain' })
  await providerFact({ provider: 'github', teammate: tm.a, region: regionId, unit: orgUnitId, day: D.fallback, model: null, costUsd: 10, costType: 'ai-credits' })
  await recon(tm.n, D.nfr, 'copilot_interactive', '5', 'acme-nfr')
  await fill(tm.n, regionId, orgUnitId, D.nfr, 'copilot-cli', 'interactive', '5', { projectId: proj.p2, reason: 'provider-day-grain' })
  await otel(tm.a, D.otel, 'claude-fable-5', '30', 3000n)
  await otel(tm.c, D.otel, 'claude-sonnet-5', '12', 1000n)
  await providerFact({ provider: 'anthropic', teammate: tm.a, region: regionId, unit: orgUnitId, day: D.otel, model: 'claude-fable-5', costUsd: 30, contextWindow: '0-200k' })
  await providerFact({ provider: 'anthropic', teammate: tm.c, region: regionId, unit: orgUnitId, day: D.otel, model: 'claude-sonnet-5', costUsd: 12, contextWindow: '200k+' })
  await providerFact({ provider: 'anthropic', teammate: tm.c, region: regionId, unit: orgUnitId, day: D.otel, model: null, costUsd: 2 })
  await t.db.insert(schema.unaccountedUsage).values({ teammateId: tm.e, regionId: regionE, orgUnitId: ouE, day: D.eBilled, tool: 'copilot-cli', surface: 'interactive', costUsd: '9', tokens: 0n })
    .returning().then(async ([u]) => {
      for (const [model, c] of [['GPT-6.1 Terra', '6'], ['Claude Opus 5.5', '3']] as const) {
        await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: u!.id, model, costUsd: c, tokens: 100n })
      }
    })
  await providerFact({ provider: 'github', teammate: tm.e, region: regionE, unit: ouE, day: D.eBilled, model: 'GPT-6.1 Terra', costUsd: 6, costType: 'ai-credits-billed:interactive' })
  await providerFact({ provider: 'github', teammate: tm.e, region: regionE, unit: ouE, day: D.eBilled, model: 'Claude Opus 5.5', costUsd: 3, costType: 'ai-credits-billed:interactive' })
  await buildUsageRollup(t.db)
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

async function captureAll() {
  const R = `region=${regionId}&${QUERY}`
  const ALL = `region=all&${QUERY}`
  return {
    driversModel: await call(driversHandler, `${R}&axis=model`),
    driversModelAll: await call(driversHandler, `${ALL}&axis=model`),
    driversRegionAll: await call(driversHandler, `${ALL}&axis=region`),
    driversTeammate: await call(driversHandler, `${R}&axis=teammate`),
    behaviour: await call(behaviourHandler, R),
    behaviourAll: await call(behaviourHandler, ALL),
    region: await call(regionHandler, R),
    regionAll: await call(regionHandler, ALL),
  }
}

type Snap = Awaited<ReturnType<typeof captureAll>>
let snap: Snap
const arm = (b: Report, provider: string): Arm => b.exposure.providers.find((p) => p.provider === provider)!
const bandUsd = (a: Arm) => Object.fromEntries(a.bands.filter((x) => x.spendUsd !== 0).map((x) => [x.band, x.spendUsd]))
const usdOf = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.key, Math.round(r.usd * 100) / 100]))

describe('the Region report reads model money through the spend module', () => {
  beforeAll(async () => {
    snap = await captureAll()
  }, 120_000)

  describe('totals do not change', () => {
    it('the region report, the model axis and the region axis agree to the cent', () => {
      expect(snap.region.kpis.genuineUsd).toBe(84)
      expect(snap.driversModel.headlineUsd).toBeCloseTo(84, 6)
      expect(snap.regionAll.kpis.genuineUsd).toBe(93)
      expect(snap.driversModelAll.headlineUsd).toBeCloseTo(93, 6)
      expect(snap.driversRegionAll.headlineUsd).toBeCloseTo(93, 6)
      const sum = (rows: Row[]) => rows.reduce((a, r) => a + r.usd, 0)
      expect(sum(snap.driversModel.rows)).toBeCloseTo(84, 6)
      expect(sum(snap.driversModelAll.rows)).toBeCloseTo(93, 6)
      expect(snap.driversModel.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 9)
    })
    it('Copilot money in the provider lane is the same $37 in the tier card, banded or not', () => {
      const g = arm(snap.behaviour, 'github')
      expect(g.bandedSpendUsd + g.unbandedSpendUsd).toBeCloseTo(37, 6)
      const gAll = arm(snap.behaviourAll, 'github')
      expect(gAll.bandedSpendUsd + gAll.unbandedSpendUsd).toBeCloseTo(46, 6)
    })
  })

  describe('intended change 1: Region Top Models names Copilot money by canonical model', () => {
    it('a billed day is one row per canonical model, with the display names folded to ids', () => {
      expect(usdOf(snap.driversModel.rows)).toEqual({
        'claude-fable-5': 30, 'gpt-6.1-terra': 16, '__null_model:provider-day-grain': 15,
        'claude-sonnet-5': 12, 'claude-sonnet-5-5': 8, 'copilot-code-review': 3,
      })
      expect(snap.driversModel.rows.find((r) => r.key === 'copilot-code-review')!.label).toBe('Copilot code review')
      expect(usdOf(snap.driversModelAll.rows)).toEqual({
        'claude-fable-5': 30, 'gpt-6.1-terra': 22, '__null_model:provider-day-grain': 15, 'claude-sonnet-5': 12,
        'claude-sonnet-5-5': 8, 'claude-opus-5-5': 3, 'copilot-code-review': 3,
      })
    })
    it('only the day-grain days stay a remainder, and its note comes from the capability copy', () => {
      const dg = snap.driversModel.rows.find((r) => r.gap_reason === 'provider-day-grain')!
      expect(dg.usd).toBe(15)
      expect(dg.note!).toMatch(/only the day's total/)
      expect(snap.driversModel.rows.filter((r) => r.note)).toHaveLength(1)
    })
    it('keeps the provenance each row came from, and the row fields the table reads', () => {
      const fable = snap.driversModel.rows.find((r) => r.key === 'claude-fable-5')!
      expect(fable.provenanceBreakdown).toEqual([{ provenance: 'otel-emitted', usd: 30 }])
      expect(fable.spendClass).toBe('indicative')
      expect(fable.indicativeReason).toBe('usage-not-yet-billed')
      expect(fable).not.toHaveProperty('dims')
      expect(fable).not.toHaveProperty('gap_reason')
    })
  })

  describe('intended change 2: the tier card bands GitHub by model tier from billed per-model money', () => {
    it('GitHub is cost-and-tokens, by tier, in interactions', () => {
      const g = arm(snap.behaviour, 'github')
      expect(g.kind).toBe('cost-and-tokens')
      expect(g.unit).toBe('interactions')
      expect(g.unbandedSpendUsd).toBe(0)
      expect(g.bandedSpendUsd).toBe(37)
      expect(bandUsd(g)).toEqual({ frontier: 16, mid: 8, unclassified: 3, 'no-model': 10 })
      expect(g.contextWindow).toBeNull()
    })
    it('the note is the day-grain copy and appears because day-grain money is in the window', () => {
      expect(arm(snap.behaviour, 'github').unbandedNote).toMatch(/only the day's total/)
      expect(arm(snap.behaviour, 'github').unbandedNote).not.toMatch(/No model split exists/)
    })
    it('a window with day totals alone reports them whole, with the same note', async () => {
      const only = await call(behaviourHandler, `region=${regionId}&from=${D.fallback}&to=${D.fallback}`)
      const g = arm(only, 'github')
      expect(g.kind).toBe('mix-only')
      expect(g.unbandedSpendUsd).toBe(10)
      expect(g.bandedSpendUsd).toBe(0)
      expect(g.unbandedNote).toMatch(/only the day's total/)
    })
    it('a window with every row priced by model has no note at all', async () => {
      const billed = await call(behaviourHandler, `region=${regionId}&from=${D.billed}&to=${D.billed}`)
      const g = arm(billed, 'github')
      expect(g.kind).toBe('cost-and-tokens')
      expect(g.bandedSpendUsd).toBe(27)
      expect(g.unbandedNote).toBeNull()
    })
    it('Anthropic context bands and tier bands are unchanged', () => {
      const a = arm(snap.behaviour, 'anthropic')
      expect(a.kind).toBe('cost-and-tokens')
      expect(a.unit).toBe('tokens')
      expect(a.bandedSpendUsd).toBe(44)
      expect(bandUsd(a)).toEqual({ frontier: 30, mid: 12, 'no-model': 2 })
      expect(a.contextWindow!.bands.map((b) => [b.band, b.spendUsd])).toEqual([['0-200k', 30], ['200k+', 12]])
      expect(a.contextWindow!.unbandedSpendUsd).toBe(2)
      expect(a.unbandedNote).toBeNull()
    })
  })
})
