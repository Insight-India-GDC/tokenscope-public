import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../../drizzle/schema'
import { scopeSql, rollupFrom, type UsageScope } from '../../reporting/engine/scope'
import {
  LANE,
  LANE_CURRENT,
  num,
  oneProjectRowsSql,
  projectModelRowsSql,
  projectsRowsSql,
  teammateRowsSql,
  windowPredicate,
  type SpendWindow,
} from '../complete-spend'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from '../provider-retention'
import { laneOwnOnProjectSql } from '../ladder'
import { settledArm, splitBounds, type RollupGate } from '../rollup-gate'
import { canonicalModel } from '../../../shared/usage/model-key'
import { sourcesOfTool } from '../../../shared/usage/provider-capabilities'
import type { SourceKey } from '../../../shared/usage/provider-capabilities'
import type { FloorDisclosure, SpendClock, SpendGap, SpendQuery, SpendRow, SpendScope } from './types'

export type SpendTx = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export interface SpendSource {
  rows: SQL
  where: SQL
  interactions: SQL
}

const COLS = `u.teammate_id, u.project_id, u.tool, u.activity, u.basis, u.model, u.usage_provenance, u.model_gap_reason, u.tokens, u.cost_usd, u.unpriced_tokens`

// why(invariant): a region or Business Unit read takes the report's own clamp, applied inside every arm so the settled rollup, the live lane and the archived days all answer to it.
function clampRowsSql(scope: UsageScope, window: SpendWindow, gate: RollupGate | null): SQL {
  const pred = scopeSql(scope)
  const mb = gate ? splitBounds(gate, window) : null
  const floorTs = sql`((${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')`
  const cols = sql.raw(COLS)
  const archived = sql`
        SELECT ${cols}, u.record_count AS interactions, (u.day::timestamp AT TIME ZONE 'UTC') AS ts_event
          FROM ${rollupFrom(scope, 'u')}
         WHERE ${pred}
           AND u.day < ${PROVIDER_ARCHIVE_FLOOR_SQL}
           AND (u.day::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
           AND (u.day::timestamp AT TIME ZONE 'UTC') <  ${window.endIso}::timestamptz`
  if (!mb) {
    return sql`(
        SELECT ${cols}, (u.share_rank = 1)::int AS interactions, u.ts_event
          FROM ${LANE_CURRENT} u
         WHERE ${pred} AND ${windowPredicate(window)} AND u.ts_event >= ${floorTs}
        UNION ALL${archived}
      )`
  }
  return sql`(
        ${settledArm(mb, sql`SELECT ${cols}, u.record_count AS interactions, (u.day::timestamp AT TIME ZONE 'UTC') AS ts_event
          FROM ${rollupFrom(scope, 'u')}
         WHERE ${pred}
           AND u.day >= ${mb.rollupFrom}::date AND u.day <= ${mb.rollupTo}::date
           AND u.day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}`)}
        SELECT ${cols}, (u.share_rank = 1)::int AS interactions, u.ts_event
          FROM ${LANE_CURRENT} u
         WHERE ${pred}
           AND u.ts_event >= ${mb.liveFrom}::timestamptz AND u.ts_event < ${window.endIso}::timestamptz
           AND u.ts_event >= ${floorTs}
        UNION ALL${archived}
      )`
}

const LIVE_INTERACTIONS = sql`(u.share_rank = 1)::int`
const ROW_INTERACTIONS = sql`u.interactions`

export function resolveSource(scope: SpendScope, window: SpendWindow, purpose: 'plain' | 'model' = 'plain'): SpendSource {
  const ids = scope.projectIds
  if (scope.teammateId) {
    const s = teammateRowsSql(scope.teammateId, window, scope.gate ?? null)
    return { ...s, interactions: ROW_INTERACTIONS }
  }
  if (scope.clamp) {
    return { rows: clampRowsSql(scope.clamp, window, scope.gate ?? null), where: sql`TRUE`, interactions: ROW_INTERACTIONS }
  }
  if (scope.sourceDays && ids && ids.length === 1) {
    return {
      rows: LANE,
      where: sql`${laneOwnOnProjectSql(ids[0]!, sql`u`)} AND ${windowPredicate(window)} AND u.usage_provenance <> 'otel-emitted'`,
      interactions: LIVE_INTERACTIONS,
    }
  }
  if (ids && ids.length === 1) {
    if (purpose === 'model') {
      const m = projectModelRowsSql(ids[0]!, window, scope.read?.assigned, scope.read?.own)
      return { ...m, interactions: ROW_INTERACTIONS }
    }
    const o = oneProjectRowsSql(ids[0]!, window, scope.read?.assigned, scope.read?.own)
    return { rows: o.rows, where: o.where, interactions: o.rows === LANE ? LIVE_INTERACTIONS : ROW_INTERACTIONS }
  }
  if (ids && ids.length === 0) throw new Error('spend: an empty project list reads nothing; the caller returns early')
  const p = projectsRowsSql(ids, window, scope.basis, scope.ownLive)
  return { rows: p.rows, where: p.where, interactions: p.rows === LANE ? LIVE_INTERACTIONS : ROW_INTERACTIONS }
}

export interface RawGroup {
  dims: Record<string, string | null>
  model: string | null
  modelLabel: string | null
  qualifier: string | null
  provenance: string | null
  reason: string | null
  usd: number
  tokens: number
  interactions: number
  unpriced: number
  tools: string[]
  agg: Record<string, string | null>
  outer: Record<string, string | null>
}

export async function readGroups(
  tx: SpendTx,
  q: SpendQuery,
  dims: Record<string, SQL>,
  purpose: 'plain' | 'model' = 'plain',
  extraWhere: SQL = sql`TRUE`,
  aggs: Record<string, SQL> = {},
  outer: Record<string, SQL> = {},
): Promise<RawGroup[]> {
  const src = resolveSource(q.scope, q.window, purpose)
  const names = Object.keys(dims)
  const dimCols = names.map((n) => sql`${dims[n]!} AS ${sql.raw(`d_${n}`)}`)
  const aggNames = Object.keys(aggs)
  const aggCols = aggNames.map((n) => sql`, (${aggs[n]!})::text AS ${sql.raw(`a_${n}`)}`)
  const groupBy = [...names.map((_, i) => sql.raw(String(i + 1))), ...[1, 2, 3].map((k) => sql.raw(String(names.length + k)))]
  const people = q.scope.people
  const outerNames = Object.keys(outer)
  const grouped = sql`
    SELECT ${sql.join([...dimCols, sql`u.model`, sql`u.usage_provenance`, sql`u.model_gap_reason AS gap_reason`], sql`, `)},
           COALESCE(SUM(u.cost_usd), 0)::text AS usd,
           COALESCE(SUM(u.tokens), 0)::text AS tokens,
           COALESCE(SUM(${src.interactions}), 0)::text AS interactions,
           COALESCE(SUM(u.unpriced_tokens), 0)::text AS unpriced,
           array_agg(DISTINCT u.tool) AS tools${sql.join(aggCols, sql``)}
      FROM ${src.rows} u${people ? sql` JOIN teammate t ON t.id = u.teammate_id` : sql``}
     WHERE ${src.where} AND ${extraWhere}${people ? sql` AND ${people}` : sql``}
     GROUP BY ${sql.join(groupBy, sql`, `)}
  `
  // why(perf): a value the caller computes once per group (a label) or once per read (a total beside the groups) rides in the groups' own statement, as outer columns, so it is not a statement of its own.
  const rows = await tx.execute<Record<string, string | string[] | null>>(
    outerNames.length === 0
      ? grouped
      : // bounded-by: the caller's outer columns, a handful named in code
        sql`SELECT g.*${sql.join(outerNames.map((n) => sql`, (${outer[n]!})::text AS ${sql.raw(`o_${n}`)}`), sql``)} FROM (${grouped}) g`,
  )
  return [...rows].map((r) => {
    const raw = (r.model as string | null) ?? null
    const m = raw ? canonicalModel(raw) : null
    return {
    dims: Object.fromEntries(names.map((n) => [n, (r[`d_${n}`] as string | null) ?? null])),
    model: m ? m.key : null,
    modelLabel: m?.label ?? null,
    qualifier: m?.qualifier ?? null,
    provenance: (r.usage_provenance as string | null) ?? null,
    reason: (r.gap_reason as string | null) ?? null,
    usd: num(r.usd),
    tokens: num(r.tokens),
    interactions: num(r.interactions),
    unpriced: num(r.unpriced),
    tools: (r.tools as string[] | null) ?? [],
    agg: Object.fromEntries(aggNames.map((n) => [n, (r[`a_${n}`] as string | null) ?? null])),
    outer: Object.fromEntries(outerNames.map((n) => [n, (r[`o_${n}`] as string | null) ?? null])),
    }
  })
}

export const UNKNOWN_GAP = 'unknown'

export function foldGroups(
  raw: readonly RawGroup[],
  pick: (g: RawGroup) => { key: string; label: string; dims?: SpendRow['dims'] },
  surface?: string | null,
): SpendRow[] {
  const out = new Map<string, SpendRow>()
  for (const g of raw) {
    const p = pick(g)
    let row = out.get(p.key)
    if (!row) {
      row = { key: p.key, label: p.label, dims: p.dims ?? {}, usd: 0, tokens: 0, interactions: 0, measured: false, unpricedTokens: 0, gaps: [], sources: [] }
      out.set(p.key, row)
    }
    row.usd += g.usd
    row.tokens += g.tokens
    row.interactions += g.interactions
    row.unpricedTokens += g.unpriced
    if (g.model) row.measured = true
    if (g.provenance) {
      row.provenances ??= {}
      row.provenances[g.provenance] = (row.provenances[g.provenance] ?? 0) + g.usd
    }
    if (g.qualifier && !(row.qualifiers ?? []).includes(g.qualifier)) row.qualifiers = [...(row.qualifiers ?? []), g.qualifier].sort()
    // why(invariant): a gap is money the provider priced without naming a model, so only an unmodelled group records one; a measured model, or a second qualifier on the same row, is never a gap.
    if (!g.model && g.usd !== 0) {
      const reason = g.reason ?? UNKNOWN_GAP
      const gap = row.gaps.find((x) => x.reason === reason)
      if (gap) gap.usd += g.usd
      else row.gaps.push({ reason, usd: g.usd })
    }
    for (const tool of g.tools) for (const s of sourcesOfTool(tool, surface)) if (!row.sources.includes(s)) row.sources.push(s)
  }
  const rows = [...out.values()]
  for (const r of rows) {
    r.gaps.sort((a, b) => a.reason.localeCompare(b.reason))
    r.sources.sort()
  }
  return rows
}

export const byUsdDesc = (a: SpendRow, b: SpendRow): number => b.usd - a.usd || a.label.localeCompare(b.label)

export async function readArchivedThrough(tx: SpendTx): Promise<string | null> {
  const rows = await tx.execute<{ archived_through: string | null }>(sql`
    SELECT archived_through::text AS archived_through FROM provider_usage_archive_state WHERE id = 'singleton'`)
  return [...rows][0]?.archived_through ?? null
}

// why(perf): reads the floor on first use and then hands the same answer to every query of the request, so no read of the request pays for it twice and a request that never reads spend pays nothing.
export function archivedThroughOnce(tx: SpendTx): PromiseLike<string | null> {
  let read: Promise<string | null> | undefined
  return { then: (ok, fail) => (read ??= readArchivedThrough(tx)).then(ok, fail) }
}

export async function readFloor(tx: SpendTx, window: SpendWindow, known?: PromiseLike<string | null>): Promise<FloorDisclosure> {
  const archivedThrough = await (known ?? readArchivedThrough(tx))
  const startDay = new Date(window.startIso).toISOString().slice(0, 10)
  return { archivedThrough, windowReachesBelow: archivedThrough !== null && startDay < archivedThrough }
}

export const isPartialDay = (day: string, clock: SpendClock | undefined): boolean =>
  clock !== undefined && day > clock.settledThrough

export function sumGaps(gaps: readonly SpendGap[]): number {
  return gaps.reduce((a, g) => a + g.usd, 0)
}

export type { SourceKey }
