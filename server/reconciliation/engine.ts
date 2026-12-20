import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import type { ReconciledLine, ReconcileResult, ReconcileCategory, LoginDayAssertions } from './types'
import { COPILOT_SURFACES, type CopilotSurface } from '../../shared/usage/copilot-surface'
import { createGovernanceKeyCache, resolveGovernanceKeyForLine } from './governance-keys'
import { decideCopilotDay, rawLogins } from './copilot-day-groups'
import { advisoryXactLock, LOCK_NAMESPACE } from '../db/advisory-lock'
import { rawHasBillingItems, rawHasBillingItemsSql, rawIsAppBilling } from './billing-items-sql'
import { COPILOT_CLI_TOOL } from '../../shared/usage/github-surface'

type Db = PostgresJsDatabase<typeof schema>

export interface ReconcileEngineOptions {
  now?: Date
  epsilonUsd?: number
  lagBufferHours?: number
  runId?: string | null
  assertions?: LoginDayAssertions
}

const DEFAULT_EPSILON_USD = 0.01
const DEFAULT_LAG_BUFFER_HOURS = 48

const OTEL_INVISIBLE: ReadonlySet<ReconcileCategory> = new Set<ReconcileCategory>([
  'copilot_code_review',
  'copilot_coding_agent',
  'web_search',
  'code_execution',
  'priority_tier',
])

export const CATEGORY_TOOL: Partial<Record<ReconcileCategory, string>> = {
  model_tokens: 'claude-code',
  copilot_interactive: 'copilot-cli',
  copilot_code_review: 'copilot-cli',
  copilot_coding_agent: 'copilot-agent',
}

export type Disposition = 'untagged' | 'walk_back' | 'matched' | 'no_install' | 'ingest_only'

export interface Classification {
  disposition: Disposition
  lagState: 'within_buffer' | 'settled' | null
  deltaUsd: number
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

function periodEndUtc(periodDate: string): Date {
  const end = new Date(`${periodDate}T00:00:00.000Z`)
  end.setUTCDate(end.getUTCDate() + 1)
  return end
}

function hoursSince(from: Date, now: Date): number {
  return (now.getTime() - from.getTime()) / 3_600_000
}

export function classifyDelta(args: {
  actualUsd: number
  otelUsd: number
  category: ReconcileCategory
  periodDate: string
  hasOtelHistory: boolean
  now: Date
  epsilonUsd: number
  lagBufferHours: number
}): Classification {
  const { actualUsd, otelUsd, category, periodDate, hasOtelHistory, now, epsilonUsd, lagBufferHours } =
    args
  const deltaUsd = round6(actualUsd - otelUsd)

  // why(provider): code review and the coding agent have no telemetry counterpart, so a small amount has nothing to match against and is kept, not dropped as rounding noise.
  const keptWhole = (category === 'copilot_code_review' || category === 'copilot_coding_agent') && actualUsd > 0
  if (!keptWhole && Math.abs(deltaUsd) <= epsilonUsd) {
    return { disposition: 'matched', lagState: null, deltaUsd }
  }

  if (deltaUsd > 0) {
    if (!hasOtelHistory && !OTEL_INVISIBLE.has(category)) {
      return { disposition: 'no_install', lagState: null, deltaUsd }
    }
    return { disposition: 'untagged', lagState: null, deltaUsd }
  }

  const settled = hoursSince(periodEndUtc(periodDate), now) >= lagBufferHours
  return { disposition: 'walk_back', lagState: settled ? 'settled' : 'within_buffer', deltaUsd }
}

interface TeammateDims {
  regionId: string
  orgUnitId: string
  costOwningUnitId: string | null
}

function unionSurfaces(a?: CopilotSurface[], b?: CopilotSurface[]): CopilotSurface[] | undefined {
  if (!a && !b) return undefined
  const all = new Set<CopilotSurface>([...(a ?? []), ...(b ?? [])])
  return COPILOT_SURFACES.filter((s) => all.has(s))
}

function aggregateByConflictKey(lines: ReconciledLine[]): ReconciledLine[] {
  const merged = new Map<string, { line: ReconciledLine; raws: unknown[] }>()
  for (const line of lines) {
    const teammateKey = line.subject.kind === 'teammate' ? line.subject.teammateId : ''
    const key = [line.provider, line.enterpriseRef, line.periodDate, line.category, line.subject.kind, teammateKey].join('|')
    const prev = merged.get(key)
    if (!prev) {
      merged.set(key, { line: { ...line }, raws: [line.raw] })
      continue
    }
    const quantity = prev.line.unit.quantity + line.unit.quantity
    const amountUsd = Number(prev.line.amountUsd) + Number(line.amountUsd)
    prev.line = {
      ...prev.line,
      unit: { ...prev.line.unit, quantity },
      amountUsd: amountUsd.toFixed(6),
      rateUsdPerUnit: quantity > 0 ? (amountUsd / quantity).toFixed(8) : prev.line.rateUsdPerUnit,
    }
    const surfaces = unionSurfaces(prev.line.surfaces, line.surfaces)
    if (surfaces) prev.line.surfaces = surfaces
    prev.raws.push(line.raw)
  }
  return [...merged.values()].map(({ line, raws }) =>
    raws.length === 1 ? line : { ...line, raw: raws },
  )
}

function surfacesParam(surfaces: CopilotSurface[] | undefined) {
  return surfaces && surfaces.length > 0 ? sql`${sql.param(surfaces)}::text[]` : sql`NULL::text[]`
}


type Exec = Pick<Db, 'execute'>

interface RefreshParams {
  actualUsdParam: string
  otelAttributedUsd: string
  deltaParam: string
  surfacesParam: ReturnType<typeof surfacesParam>
  actualQtyParam: string | null
  rawJson: string
  providerOrgId: string | null
  providerEnterpriseId: string | null
  governanceKeyStatus: string
}

// why(invariant): a day that now matches must not leave its earlier proposed row standing, or its old amount is counted beside the new split.
async function refreshProposedInPlace(
  tx: Exec,
  line: ReconciledLine,
  p: RefreshParams,
  runId: string | null,
): Promise<'updated' | 'unchanged' | 'absent'> {
  const teammateId = line.subject.kind === 'teammate' ? line.subject.teammateId : null
  // why(invariant): a refresh records its run like any other write, so the freshness check (copilot-day-correction.md) sees who last changed the row.
  const updated = await tx.execute<{ id: string }>(sql`
    UPDATE reconciliation_record SET
      actual_usd = ${p.actualUsdParam}::numeric,
      otel_attributed_usd = ${p.otelAttributedUsd}::numeric,
      delta_usd = ${p.deltaParam}::numeric,
      disposition = 'matched',
      lag_state = NULL,
      surfaces = ${p.surfacesParam},
      actual_qty = ${p.actualQtyParam}::numeric,
      actual_unit_type = ${line.unit.unitType},
      spend_class = ${line.spendClass},
      indicative_reason = ${line.indicativeReason ?? null},
      raw = ${p.rawJson}::jsonb,
      license_org = ${line.licenseOrg ?? null},
      provider_org_id = ${p.providerOrgId}::uuid,
      provider_enterprise_id = ${p.providerEnterpriseId}::uuid,
      governance_key_status = ${p.governanceKeyStatus},
      run_id = COALESCE(${runId}::uuid, run_id),
      computed_at = now()
    WHERE status = 'proposed'
      AND provider = ${line.provider} AND enterprise_ref = ${line.enterpriseRef}
      AND period_date = ${line.periodDate}::date AND category = ${line.category}
      AND scope = ${line.subject.kind === 'org' ? 'org' : 'teammate'}
      AND COALESCE(teammate_id, '00000000-0000-0000-0000-000000000000'::uuid)
          = COALESCE(${teammateId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
      AND ${line.periodDate}::date >= COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)
      AND (actual_usd, otel_attributed_usd, delta_usd, disposition, lag_state, surfaces, actual_qty, actual_unit_type, spend_class, indicative_reason, raw, license_org, provider_org_id, provider_enterprise_id, governance_key_status)
          IS DISTINCT FROM
          (${p.actualUsdParam}::numeric, ${p.otelAttributedUsd}::numeric, ${p.deltaParam}::numeric, 'matched'::text, NULL::text, ${p.surfacesParam},
           ${p.actualQtyParam}::numeric, ${line.unit.unitType}::text, ${line.spendClass}::text, ${line.indicativeReason ?? null}::text, ${p.rawJson}::jsonb, ${line.licenseOrg ?? null}::text, ${p.providerOrgId}::uuid, ${p.providerEnterpriseId}::uuid, ${p.governanceKeyStatus}::text)
    RETURNING id::text AS id
  `)
  if (updated.length > 0) return 'updated' as const
  // why(invariant): a stored row that already equals the line is unchanged, not missing, so the caller neither writes nor counts it again.
  const same = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM reconciliation_record
     WHERE status = 'proposed'
       AND provider = ${line.provider} AND enterprise_ref = ${line.enterpriseRef}
       AND period_date = ${line.periodDate}::date AND category = ${line.category}
       AND scope = ${line.subject.kind === 'org' ? 'org' : 'teammate'}
       AND COALESCE(teammate_id, '00000000-0000-0000-0000-000000000000'::uuid)
           = COALESCE(${teammateId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       AND (actual_usd, otel_attributed_usd, delta_usd, disposition, lag_state, surfaces, actual_qty, actual_unit_type, spend_class, indicative_reason, raw, license_org, provider_org_id, provider_enterprise_id, governance_key_status)
           IS NOT DISTINCT FROM
           (${p.actualUsdParam}::numeric, ${p.otelAttributedUsd}::numeric, ${p.deltaParam}::numeric, 'matched'::text, NULL::text, ${p.surfacesParam},
            ${p.actualQtyParam}::numeric, ${line.unit.unitType}::text, ${line.spendClass}::text, ${line.indicativeReason ?? null}::text, ${p.rawJson}::jsonb, ${line.licenseOrg ?? null}::text, ${p.providerOrgId}::uuid, ${p.providerEnterpriseId}::uuid, ${p.governanceKeyStatus}::text)
     LIMIT 1
  `)
  return same.length > 0 ? ('unchanged' as const) : ('absent' as const)
}

interface PreparedLine {
  line: ReconciledLine
  scope: 'org' | 'teammate'
  teammateId: string | null
  actualUsd: number
  otelUsd: number
  cls: Classification
  govKey: { providerOrgId: string | null; providerEnterpriseId: string | null }
  govKeyStatus: string
}

interface EngineContext {
  db: Db
  now: Date
  epsilonUsd: number
  lagBufferHours: number
  runId: string | null
  result: ReconcileResult
  dimsCache: Map<string, TeammateDims | null>
  historyCache: Map<string, boolean>
  govKeyCache: ReturnType<typeof createGovernanceKeyCache>
  changedDays: Set<string>
}

async function prepareLine(ctx: EngineContext, line: ReconciledLine): Promise<PreparedLine> {
  const { db } = ctx
  const scope = line.subject.kind === 'org' ? 'org' : 'teammate'
  const teammateId = line.subject.kind === 'teammate' ? line.subject.teammateId : null
  const tool = CATEGORY_TOOL[line.category]
  const actualUsd = Number(line.amountUsd)
  const rate = Number(line.rateUsdPerUnit)

  let otelUsd = 0
  let hasOtelHistory = false
  if (scope === 'teammate' && teammateId && tool && !OTEL_INVISIBLE.has(line.category)) {
    const telemetryFilter =
      line.unit.unitType === 'ai-credits' ? sql`` : sql`AND cost_basis <> 'telemetry-only'`
    const [agg] = await db.execute<{ usd: string; credits: string }>(sql`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd,
             COALESCE(SUM(credit_qty), 0)::text AS credits
      FROM attribution_record
      WHERE teammate_id = ${teammateId}::uuid
        -- why(perf): a bare range on ts_event lets the planner prune other months and use (teammate_id, ts_event)
        AND ts_event >= (${line.periodDate}::date::timestamp AT TIME ZONE 'UTC')
        AND ts_event < ((${line.periodDate}::date + 1)::timestamp AT TIME ZONE 'UTC')
        AND tool = ${tool}
        ${telemetryFilter}
    `)
    otelUsd =
      line.unit.unitType === 'ai-credits'
        ? round6(Number(agg?.credits ?? 0) * rate)
        : Number(agg?.usd ?? 0)

    const historyKey = `${teammateId}:${tool}`
    if (ctx.historyCache.has(historyKey)) {
      hasOtelHistory = ctx.historyCache.get(historyKey)!
    } else {
      const [h] = await db.execute<{ has: boolean }>(sql`
        SELECT EXISTS(
          SELECT 1 FROM attribution_record WHERE teammate_id = ${teammateId}::uuid AND tool = ${tool}
        ) AS has
      `)
      hasOtelHistory = h?.has ?? false
      ctx.historyCache.set(historyKey, hasOtelHistory)
    }
  }

  const cls = classifyDelta({
    actualUsd,
    otelUsd,
    category: line.category,
    periodDate: line.periodDate,
    hasOtelHistory,
    now: ctx.now,
    epsilonUsd: ctx.epsilonUsd,
    lagBufferHours: ctx.lagBufferHours,
  })

  // why(invariant): the organisation and governance keys are resolved before the matched branch, so an unchanged-amount refresh still carries the current license_org and keys that overage exemptions read.
  const govKey = await resolveGovernanceKeyForLine(db, ctx.govKeyCache, {
    provider: line.provider,
    enterpriseRef: line.enterpriseRef,
    licenseOrg: line.licenseOrg,
  })
  const govKeyStatus = govKey.providerOrgId || govKey.providerEnterpriseId ? 'resolved' : 'unresolved'
  return { line, scope, teammateId, actualUsd, otelUsd, cls, govKey, govKeyStatus }
}

async function resolveDims(ctx: EngineContext, teammateId: string): Promise<TeammateDims | null> {
  let dims = ctx.dimsCache.get(teammateId)
  if (dims === undefined) {
    const [row] = await ctx.db.execute<{ region_id: string; org_unit_id: string; cost_owning_unit_id: string | null }>(sql`
      SELECT t.region_id::text AS region_id, t.org_unit_id::text AS org_unit_id,
             c.cost_owning_unit_id::text AS cost_owning_unit_id
      FROM teammate t
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
      WHERE t.id = ${teammateId}::uuid
    `)
    dims = row ? { regionId: row.region_id, orgUnitId: row.org_unit_id, costOwningUnitId: row.cost_owning_unit_id } : null
    ctx.dimsCache.set(teammateId, dims)
  }
  return dims
}

function refreshParamsOf(p: PreparedLine): RefreshParams {
  return {
    actualUsdParam: p.actualUsd.toFixed(6),
    otelAttributedUsd: round6(p.otelUsd).toFixed(6),
    deltaParam: p.cls.deltaUsd.toFixed(6),
    surfacesParam: surfacesParam(p.line.surfaces),
    actualQtyParam: Number.isFinite(p.line.unit.quantity) ? p.line.unit.quantity.toFixed(6) : null,
    rawJson: JSON.stringify(p.line.raw ?? null),
    providerOrgId: p.govKey.providerOrgId,
    providerEnterpriseId: p.govKey.providerEnterpriseId,
    governanceKeyStatus: p.govKeyStatus,
  }
}

// why(invariant): the caller holds the table lock and has checked the archive floor before any upsert.
async function upsertLine(
  tx: Exec,
  p: PreparedLine,
  dims: { regionId: string | null; orgUnitId: string | null; costOwningUnitId: string | null },
  runId: string | null,
): Promise<boolean> {
  const { line, scope, teammateId, cls, govKey, govKeyStatus } = p
  const actualQtyParam = Number.isFinite(line.unit.quantity) ? line.unit.quantity.toFixed(6) : null
  const rows = await tx.execute<{ id: string }>(sql`
    INSERT INTO reconciliation_record (
      provider, enterprise_ref, license_org, period_date, category, scope,
      teammate_id, region_id, org_unit_id, cost_owning_unit_id,
      actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
      spend_class, indicative_reason, disposition, lag_state, raw, status, run_id,
      provider_org_id, provider_enterprise_id, governance_key_status, surfaces
    ) VALUES (
      ${line.provider}, ${line.enterpriseRef}, ${line.licenseOrg}, ${line.periodDate}::date,
      ${line.category}, ${scope},
      ${teammateId}, ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId},
      ${actualQtyParam}::numeric, ${line.unit.unitType}, ${p.actualUsd.toFixed(6)}::numeric,
      ${round6(p.otelUsd).toFixed(6)}::numeric, ${cls.deltaUsd.toFixed(6)}::numeric,
      ${line.spendClass}, ${line.indicativeReason ?? null}, ${cls.disposition}, ${cls.lagState},
      ${JSON.stringify(line.raw ?? null)}::jsonb, 'proposed', ${runId},
      ${govKey.providerOrgId}::uuid, ${govKey.providerEnterpriseId}::uuid, ${govKeyStatus},
      ${surfacesParam(line.surfaces)}
    )
    ON CONFLICT (
      provider, enterprise_ref, period_date, category, scope,
      (COALESCE(teammate_id, '00000000-0000-0000-0000-000000000000'::uuid))
    ) WHERE status = 'proposed'
    DO UPDATE SET
      license_org = EXCLUDED.license_org,
      region_id = EXCLUDED.region_id,
      org_unit_id = EXCLUDED.org_unit_id,
      cost_owning_unit_id = EXCLUDED.cost_owning_unit_id,
      provider_org_id = EXCLUDED.provider_org_id,
      provider_enterprise_id = EXCLUDED.provider_enterprise_id,
      governance_key_status = EXCLUDED.governance_key_status,
      actual_qty = EXCLUDED.actual_qty,
      actual_unit_type = EXCLUDED.actual_unit_type,
      actual_usd = EXCLUDED.actual_usd,
      otel_attributed_usd = EXCLUDED.otel_attributed_usd,
      delta_usd = EXCLUDED.delta_usd,
      spend_class = EXCLUDED.spend_class,
      indicative_reason = EXCLUDED.indicative_reason,
      disposition = EXCLUDED.disposition,
      lag_state = EXCLUDED.lag_state,
      raw = EXCLUDED.raw,
      surfaces = EXCLUDED.surfaces,
      run_id = EXCLUDED.run_id,
      computed_at = now()
    WHERE (reconciliation_record.raw,
           reconciliation_record.license_org, reconciliation_record.region_id,
           reconciliation_record.org_unit_id, reconciliation_record.cost_owning_unit_id,
           reconciliation_record.provider_org_id, reconciliation_record.provider_enterprise_id,
           reconciliation_record.governance_key_status, reconciliation_record.actual_qty,
           reconciliation_record.actual_unit_type, reconciliation_record.actual_usd,
           reconciliation_record.otel_attributed_usd, reconciliation_record.delta_usd,
           reconciliation_record.spend_class, reconciliation_record.indicative_reason,
           reconciliation_record.disposition, reconciliation_record.lag_state,
           reconciliation_record.surfaces)
      IS DISTINCT FROM
          (EXCLUDED.raw,
           EXCLUDED.license_org, EXCLUDED.region_id,
           EXCLUDED.org_unit_id, EXCLUDED.cost_owning_unit_id,
           EXCLUDED.provider_org_id, EXCLUDED.provider_enterprise_id,
           EXCLUDED.governance_key_status, EXCLUDED.actual_qty,
           EXCLUDED.actual_unit_type, EXCLUDED.actual_usd,
           EXCLUDED.otel_attributed_usd, EXCLUDED.delta_usd,
           EXCLUDED.spend_class, EXCLUDED.indicative_reason,
           EXCLUDED.disposition, EXCLUDED.lag_state,
           EXCLUDED.surfaces)
    RETURNING id::text AS id
  `)
  return rows.length > 0
}

async function recordLateArrival(tx: Exec, line: { provider: string; enterpriseRef: string; periodDate: string }): Promise<void> {
  await tx.execute(sql`
    INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
    VALUES (${`reconciliation:${line.provider}:${line.enterpriseRef}`}, ${line.periodDate}::date, ${line.provider}, now(), now(), 1)
    ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1`)
}

async function isBelowArchiveFloor(tx: Exec, periodDate: string): Promise<boolean> {
  const [floor] = [
    ...(await tx.execute<{ below: boolean }>(sql`
      SELECT ${periodDate}::date < COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS below`)),
  ]
  return floor?.below === true
}

async function writePrepared(
  ctx: EngineContext,
  tx: Exec,
  p: PreparedLine,
  opts: { dims?: TeammateDims | null; belowFloor: boolean },
): Promise<boolean> {
  const { result, runId } = ctx
  const { line, cls, teammateId } = p
  if (cls.disposition === 'matched') {
    result.matched += 1
    const refreshed = await refreshProposedInPlace(tx, line, refreshParamsOf(p), runId)
    if (refreshed === 'updated') {
      result.recordsWritten += 1
      if (line.provider === 'github') ctx.changedDays.add(line.periodDate)
    }
    // why(provider): a Copilot CLI / IDE amount that matches telemetry on its first pull is still a surface of the day's money, so any positive amount is stored (epsilon is a match tolerance, not a floor); any other provider's match writes nothing.
    const keepMatched = line.provider === 'github' && line.category === 'copilot_interactive' && p.actualUsd > 0
    if (refreshed !== 'absent' || !keepMatched) return true
  }

  let dims: { regionId: string | null; orgUnitId: string | null; costOwningUnitId: string | null } = {
    regionId: null,
    orgUnitId: null,
    costOwningUnitId: line.subject.kind === 'org' ? line.subject.costOwningUnitId : null,
  }
  if (teammateId) {
    const td = opts.dims === undefined ? await resolveDims(ctx, teammateId) : opts.dims
    if (!td) {
      result.skippedUnresolved += 1
      return false
    }
    dims = { regionId: td.regionId, orgUnitId: td.orgUnitId, costOwningUnitId: dims.costOwningUnitId ?? td.costOwningUnitId }
  }

  if (cls.disposition === 'walk_back') result.under += 1
  else if (cls.disposition !== 'matched') result.over += 1

  if (opts.belowFloor) {
    await recordLateArrival(tx, line)
    return true
  }
  const changed = await upsertLine(tx, p, dims, runId)
  result.recordsWritten += 1
  if (changed && line.provider === 'github') ctx.changedDays.add(line.periodDate)
  return true
}

async function writeLineAlone(ctx: EngineContext, p: PreparedLine): Promise<void> {
  // why(invariant): the table lock comes first, in its own statement, so the floor read next is the one a finished retirement left; a day below it is logged as arrived after archive and not written, so a provider correction cannot change a figure the retirement proved equal.
  await ctx.db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE reconciliation_record IN ROW EXCLUSIVE MODE`)
    await writePrepared(ctx, tx, p, { belowFloor: await isBelowArchiveFloor(tx, p.line.periodDate) })
  })
}

function teammateKey(line: ReconciledLine): string {
  return `${line.subject.kind === 'teammate' ? line.subject.teammateId : ''}|${line.category}`
}


// why(invariant): a person-day replaced by GitHub billing lines retires every applied row of the person (a total, or an earlier split), since an applied row beats the new proposed ones; a one-line total that becomes split also marks the day's decision for inheritance; the proposed row is rewritten by the upsert, an applied one is retired here, and the person's decision on the day is marked so the new surface rows inherit it.
async function retireOneLineTotals(
  tx: Exec,
  day: { enterpriseRef: string; periodDate: string },
  teammateIds: string[],
  runId: string | null,
): Promise<boolean> {
  if (teammateIds.length === 0) return false
  const oneLine = await tx.execute<{ teammate_id: string; status: string }>(sql`
    SELECT r.teammate_id::text AS teammate_id, r.status
      FROM reconciliation_record r
     WHERE r.provider = 'github' AND r.scope = 'teammate' AND r.enterprise_ref = ${day.enterpriseRef}
       AND r.period_date = ${day.periodDate}::date AND r.status IN ('proposed', 'applied')
       AND r.teammate_id = ANY(${sql.param(teammateIds)}::uuid[])
       AND NOT ${rawHasBillingItemsSql('r')}`)
  const split = [...new Set(oneLine.map((r) => r.teammate_id))]
  const retired = await tx.execute<{ id: string }>(sql`
    UPDATE reconciliation_record r SET status = 'superseded', run_id = COALESCE(${runId}::uuid, r.run_id), computed_at = now()
     WHERE r.provider = 'github' AND r.scope = 'teammate' AND r.enterprise_ref = ${day.enterpriseRef}
       AND r.period_date = ${day.periodDate}::date AND r.status = 'applied'
       AND r.teammate_id = ANY(${sql.param(teammateIds)}::uuid[])
    RETURNING r.id::text AS id`)
  if (split.length === 0) return retired.length > 0
  await tx.execute(sql`
    UPDATE unaccounted_usage SET pre_surface_split = true
     WHERE teammate_id = ANY(${sql.param(split)}::uuid[]) AND day = ${day.periodDate}::date
       AND tool = ${COPILOT_CLI_TOOL} AND surface = 'interactive' AND NOT pre_surface_split`)
  return retired.length > 0
}

// why(invariant): month close takes the month's exclusive advisory lock; a shared try-lock never waits (a wait here would invert the lock order), and a month that is closed, or closing, is not re-split.
async function monthOpenForSplit(tx: Exec, periodDate: string): Promise<boolean> {
  const month = `${periodDate.slice(0, 7)}-01`
  const [got] = await tx.execute<{ ok: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock_shared(${LOCK_NAMESPACE.reportingSnapshot}::int, hashtext(${month})::int) AS ok`)
  if (got?.ok !== true) return false
  const closed = await tx.execute(sql`SELECT 1 FROM reporting_snapshot WHERE period_month = ${month}::date AND closed_at IS NOT NULL`)
  return closed.length === 0
}

// why(invariant): one transaction per enterprise-day, so every login group is replaced whole or left exactly as stored.
async function writeCopilotDay(
  ctx: EngineContext,
  day: { enterpriseRef: string; periodDate: string },
  prepared: PreparedLine[],
  asserted: ReadonlySet<string>,
  held: { teammates: ReadonlySet<string>; countUntouched: boolean },
): Promise<void> {
  const { db, result, runId } = ctx
  const dimsByLine = new Map<PreparedLine, TeammateDims | null>()
  for (const p of prepared) dimsByLine.set(p, p.teammateId ? await resolveDims(ctx, p.teammateId) : null)

  // why(invariant): a line the engine cannot write (its person has no unit) makes its logins unknown for the day, so its group is held rather than written in part.
  const usable: PreparedLine[] = []
  const known = new Set(asserted)
  for (const p of prepared) {
    if (p.teammateId && !dimsByLine.get(p)) {
      result.skippedUnresolved += 1
      for (const l of rawLogins(p.line.raw)) known.delete(l)
      continue
    }
    usable.push(p)
  }

  await db.transaction(async (tx) => {
    // why(invariant): the table lock first, then the enterprise-day key, the one order every writer of these rows takes; the floor read after both is the one a finished archival left.
    await tx.execute(sql`LOCK TABLE reconciliation_record IN ROW EXCLUSIVE MODE`)
    await tx.execute(advisoryXactLock('copilotDay', `${day.enterpriseRef}|${day.periodDate}`))
    if (await isBelowArchiveFloor(tx, day.periodDate)) {
      if (prepared.length > 0 || asserted.size > 0) await recordLateArrival(tx, { provider: 'github', ...day })
      return
    }

    const stored = await tx.execute<{ id: string; teammate_id: string | null; category: string; raw: unknown; live: boolean; later: boolean }>(sql`
      SELECT r.id::text AS id, r.teammate_id::text AS teammate_id, r.category, r.raw,
             (r.status = 'proposed') AS live,
             COALESCE(w.started_at > COALESCE((SELECT started_at FROM worker_run WHERE id = ${runId}::uuid), now()), false) AS later
        FROM reconciliation_record r
        LEFT JOIN worker_run w ON w.id = r.run_id
       WHERE r.provider = 'github' AND r.scope = 'teammate'
         AND r.enterprise_ref = ${day.enterpriseRef}
         AND r.period_date = ${day.periodDate}::date
         AND r.status IN ('proposed', 'applied', 'superseded')`)

    const decision = decideCopilotDay({
      lines: usable.map((p) => ({ key: teammateKey(p.line), logins: rawLogins(p.line.raw) })),
      rows: [...stored].map((r) => ({
        id: r.id,
        key: `${r.teammate_id ?? ''}|${r.category}`,
        logins: rawLogins(r.raw),
        live: r.live === true,
        later: r.later === true,
      })),
      asserted: known,
      heldTeammates: held.teammates,
      countUntouched: held.countUntouched,
    })
    result.held += decision.held

    for (const group of decision.replaced) {
      const hasBilled = group.lines.some((i) => rawIsAppBilling(usable[i]!.line.raw))
      if (hasBilled && !(await monthOpenForSplit(tx, day.periodDate))) {
        result.held += 1
        continue
      }
      const billed = [...new Set(group.lines.map((i) => usable[i]!).filter((p) => p.teammateId && rawHasBillingItems(p.line.raw)).map((p) => p.teammateId!))]
      if (await retireOneLineTotals(tx, day, billed, runId)) ctx.changedDays.add(day.periodDate)
      for (const i of group.lines) {
        const p = usable[i]!
        await writePrepared(ctx, tx, p, { dims: dimsByLine.get(p) ?? null, belowFloor: false })
      }
      if (group.retire.length > 0) {
        const retired = await tx.execute<{ id: string }>(sql`
          UPDATE reconciliation_record SET status = 'superseded', run_id = COALESCE(${runId}::uuid, run_id), computed_at = now()
           WHERE id = ANY(${sql.param(group.retire)}::uuid[]) AND status = 'proposed'
          RETURNING id::text AS id`)
        result.superseded += retired.length
        result.recordsWritten += retired.length
        if (retired.length > 0) ctx.changedDays.add(day.periodDate)
      }
      if (runId && group.stamp.length > 0) {
        await tx.execute(sql`
          UPDATE reconciliation_record SET run_id = ${runId}::uuid
           WHERE id = ANY(${sql.param(group.stamp)}::uuid[]) AND run_id IS DISTINCT FROM ${runId}::uuid`)
      }
    }
  })
}

export async function runReconcileEngine(
  db: Db,
  lines: ReconciledLine[],
  opts: ReconcileEngineOptions = {},
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    linesProcessed: 0,
    recordsWritten: 0,
    over: 0,
    under: 0,
    matched: 0,
    skippedUnresolved: 0,
    skippedInvalid: 0,
    superseded: 0,
    unasserted: opts.assertions?.failed ?? 0,
    held: 0,
    changedDays: [],
  }
  const ctx: EngineContext = {
    db,
    now: opts.now ?? new Date(),
    epsilonUsd: opts.epsilonUsd ?? DEFAULT_EPSILON_USD,
    lagBufferHours: opts.lagBufferHours ?? DEFAULT_LAG_BUFFER_HOURS,
    runId: opts.runId ?? null,
    result,
    dimsCache: new Map(),
    historyCache: new Map(),
    govKeyCache: createGovernanceKeyCache(),
    changedDays: new Set(),
  }

  const isCopilotDayLine = (l: ReconciledLine) => l.provider === 'github' && l.subject.kind === 'teammate'
  const dayKey = (ent: string, d: string) => `${ent}\u0000${d}`
  // why(invariant): a line dropped as invalid makes its logins unknown for its day, so a group it belongs to is held, not replaced without it.
  const dropped = new Map<string, Set<string>>()
  const droppedTeammates = new Map<string, Set<string>>()

  const validLines: ReconciledLine[] = []
  for (const line of lines) {
    result.linesProcessed += 1
    const usd = Number(line.amountUsd)
    const lineRate = Number(line.rateUsdPerUnit)
    if (
      String(line.amountUsd).trim() === '' ||
      !Number.isFinite(usd) ||
      (line.unit.unitType === 'ai-credits' &&
        (String(line.rateUsdPerUnit).trim() === '' || !Number.isFinite(lineRate)))
    ) {
      result.skippedInvalid += 1
      if (isCopilotDayLine(line)) {
        const k = dayKey(line.enterpriseRef, line.periodDate)
        const set = dropped.get(k) ?? new Set<string>()
        for (const l of rawLogins(line.raw)) set.add(l)
        dropped.set(k, set)
        if (line.subject.kind === 'teammate') {
          const people = droppedTeammates.get(k) ?? new Set<string>()
          people.add(line.subject.teammateId)
          droppedTeammates.set(k, people)
        }
        result.unasserted += 1
      }
      continue
    }
    validLines.push(line)
  }

  const merged = aggregateByConflictKey(validLines)

  const copilotDays = new Map<string, { enterpriseRef: string; periodDate: string; lines: ReconciledLine[] }>()
  const dayOf = (enterpriseRef: string, periodDate: string) => {
    const k = dayKey(enterpriseRef, periodDate)
    let d = copilotDays.get(k)
    if (!d) {
      d = { enterpriseRef, periodDate, lines: [] }
      copilotDays.set(k, d)
    }
    return d
  }
  for (const line of merged) {
    if (isCopilotDayLine(line)) dayOf(line.enterpriseRef, line.periodDate).lines.push(line)
    else await writeLineAlone(ctx, await prepareLine(ctx, line))
  }
  if (opts.assertions) {
    for (const periodDate of [...(opts.assertions.days ?? []), ...opts.assertions.asserted.keys()]) {
      dayOf(opts.assertions.enterpriseRef, periodDate)
    }
  }

  for (const [k, day] of copilotDays) {
    // why(invariant): the adapter states which login-days it fetched whole; a caller with no statement (a test, a one-off) asserts exactly the logins of its own lines.
    const asserted = new Set<string>()
    if (opts.assertions) {
      if (opts.assertions.enterpriseRef.toLowerCase() === day.enterpriseRef.toLowerCase()) {
        for (const l of opts.assertions.asserted.get(day.periodDate) ?? []) asserted.add(l.toLowerCase())
      }
    } else {
      for (const line of day.lines) for (const l of rawLogins(line.raw)) asserted.add(l)
    }
    for (const l of dropped.get(k) ?? []) asserted.delete(l)
    const heldTeammates = new Set<string>(droppedTeammates.get(k) ?? [])
    if (opts.assertions && opts.assertions.enterpriseRef.toLowerCase() === day.enterpriseRef.toLowerCase()) {
      for (const id of opts.assertions.heldTeammates?.get(day.periodDate) ?? []) heldTeammates.add(id)
    }
    const prepared: PreparedLine[] = []
    for (const line of day.lines) prepared.push(await prepareLine(ctx, line))
    await writeCopilotDay(ctx, day, prepared, asserted, { teammates: heldTeammates, countUntouched: opts.assertions !== undefined })
  }

  result.changedDays = [...ctx.changedDays].sort()
  return result
}
