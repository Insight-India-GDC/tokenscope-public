import { sql, type SQL } from 'drizzle-orm'
import { ladderSharesSql } from '../ladder'
import { num } from '../complete-spend'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import { COPILOT_SURFACE_LABELS, type CopilotSurface } from '../../../shared/usage/copilot-surface'
import { readFloor, resolveSource, type SpendTx } from './core'
import type { SpendQuery, SpendResult, SpendRow } from './types'

const CLI = PROVIDER_CAPABILITIES['copilot-code-review'].tools[0]!
const AGENT = PROVIDER_CAPABILITIES['copilot-coding-agent'].tools[0]!
const REVIEW_SURFACE = PROVIDER_CAPABILITIES['copilot-code-review'].surface!
const AGENT_SURFACE = PROVIDER_CAPABILITIES['copilot-coding-agent'].surface! as CopilotSurface
const INTERACTIVE_SURFACE = PROVIDER_CAPABILITIES['copilot-interactive'].surface! as CopilotSurface

const surfaceLabel = (k: CopilotSurface): string => COPILOT_SURFACE_LABELS[k]

export const UNSPLIT_KEY = 'unsplit'
export type SurfaceKey = CopilotSurface | typeof UNSPLIT_KEY
export const UNSPLIT_APP_DAY = 'app-priced-day'
export const UNSPLIT_STALE = 'stale-rollup'

export interface SurfacePersonDay {
  teammateId: string
  day: string
  // why(invariant): the lane row's kind of work when the read asked for it (`byActivity`), '' when the row has none or the read did not ask.
  activity: string
  surface: SurfaceKey
  usd: number
}

// why(provider): the lane tools whose money is cut into surfaces; the interactive tool's App label is a day-grain row of its own and is not one of them.
export const SURFACE_SPLIT_TOOLS: readonly string[] = [CLI, AGENT]

const CAP_KEY = {
  [INTERACTIVE_SURFACE]: 'copilot-interactive',
  [REVIEW_SURFACE]: 'copilot-code-review',
  [AGENT_SURFACE]: 'copilot-coding-agent',
} as Record<CopilotSurface, SpendRow['sources'][number]>

// why(provider): a review row tagged to the project counts whole, an untagged one by the project's share on the ladder; for a person it is their whole row.
function reviewMoneySql(q: SpendQuery, byActivity: boolean): SQL {
  const w = q.window
  const act = byActivity ? sql`COALESCE(uu.activity, '')` : sql`''::text`
  const day = sql`(uu.day::timestamp AT TIME ZONE 'UTC') >= ${w.startIso}::timestamptz AND (uu.day::timestamp AT TIME ZONE 'UTC') < ${w.endIso}::timestamptz`
  if (q.scope.teammateId) {
    return sql`
      SELECT uu.teammate_id::text AS teammate_id, uu.day::text AS day, ${act} AS activity, SUM(uu.cost_usd)::text AS review_usd
        FROM unaccounted_usage uu
       WHERE uu.teammate_id = ${q.scope.teammateId}::uuid AND uu.tool = ${CLI} AND uu.surface = ${REVIEW_SURFACE} AND ${day}
       GROUP BY 1, 2, 3`
  }
  const projectId = q.scope.projectIds![0]!
  return sql`
      SELECT uu.teammate_id::text AS teammate_id, uu.day::text AS day, ${act} AS activity,
             SUM(CASE WHEN uu.project_id = ${projectId}::uuid THEN uu.cost_usd
                      ELSE uu.cost_usd * COALESCE(sh.pct, 0) / 100 END)::text AS review_usd
        FROM unaccounted_usage uu
        LEFT JOIN LATERAL (
          SELECT SUM(s.pct) AS pct
            FROM ${ladderSharesSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`)} s
           WHERE s.project_id = ${projectId}::uuid AND s.live
        ) sh ON uu.project_id IS NULL AND uu.project_basis IS DISTINCT FROM 'person-none'
       WHERE uu.tool = ${CLI} AND uu.surface = ${REVIEW_SURFACE} AND ${day}
         AND (uu.project_id = ${projectId}::uuid OR (uu.project_id IS NULL AND sh.pct IS NOT NULL))
       GROUP BY 1, 2, 3`
}

export async function spendBySurface(
  tx: SpendTx,
  q: SpendQuery,
  opts: { byActivity?: boolean } = {},
): Promise<SpendResult & { personDays: SurfacePersonDay[] }> {
  const byActivity = opts.byActivity === true
  const actCol = byActivity ? sql`COALESCE(u.activity, '')` : sql`''::text`
  if (!q.scope.teammateId && q.scope.projectIds?.length !== 1) {
    throw new Error('spendBySurface reads one project or one person')
  }
  const src = resolveSource(q.scope, q.window)
  const people = q.scope.people
  const w = q.window
  // why(perf): the lane's days, the review money and the unsplit flags answer one question and share their person-days, so they are one statement: three rows of a `kind` column, not three round trips.
  const [cut, floor] = await Promise.all([
    tx.execute<{ kind: 'lane' | 'review' | 'flag'; teammate_id: string; day: string; activity: string; a: string | null; b: string | null; flag: boolean | null }>(sql`
      WITH lane AS (
        SELECT u.teammate_id, (u.ts_event AT TIME ZONE 'UTC')::date AS day, ${actCol} AS activity,
               COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${CLI}), 0)::text AS cli_usd,
               COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${AGENT}), 0)::text AS agent_usd,
               bool_or(u.tool = ${CLI}) AS has_cli
          FROM ${src.rows} u${people ? sql` JOIN teammate t ON t.id = u.teammate_id` : sql``}
         WHERE ${src.where} AND u.tool IN (${CLI}, ${AGENT})${people ? sql` AND ${people}` : sql``}
         GROUP BY 1, 2, 3
      ),
      review AS (${reviewMoneySql(q, byActivity)}),
      d AS MATERIALIZED (SELECT DISTINCT l.teammate_id, l.day FROM lane l WHERE l.has_cli),
      -- why(provider): any App label says the person's money is not priced per surface; priced money on another surface with no review row of its own says the same. Asked per person-day so only those days drop out.
      w AS (
        SELECT v.teammate_id, v.day,
               bool_or(v.surfaces_used IS NOT NULL) AS app_labels,
               bool_or(v.surface <> ${INTERACTIVE_SURFACE} AND v.usage_usd > 0) AS priced_other
          FROM v_copilot_surface_daily v
         WHERE v.tool = ${CLI}
           AND v.teammate_id = ANY (ARRAY(SELECT DISTINCT teammate_id FROM d))
           AND v.day >= (${w.startIso}::timestamptz AT TIME ZONE 'UTC')::date
           AND v.day <= ((${w.endIso}::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date
         GROUP BY v.teammate_id, v.day
      )
      SELECT 'lane' AS kind, teammate_id::text, day::text, activity, cli_usd AS a, agent_usd AS b, NULL::boolean AS flag FROM lane
      UNION ALL
      SELECT 'review', teammate_id, day, activity, review_usd, NULL, NULL FROM review
      UNION ALL
      SELECT 'flag', d.teammate_id::text, d.day::text, '',  NULL, NULL,
             (w.app_labels OR (w.priced_other AND NOT EXISTS (
                SELECT 1 FROM unaccounted_usage uu
                 WHERE uu.teammate_id = d.teammate_id AND uu.day = d.day AND uu.tool = ${CLI}
                   AND uu.surface = ${REVIEW_SURFACE})))
        FROM d JOIN w ON w.teammate_id = d.teammate_id AND w.day = d.day`),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const lane = cut.filter((r) => r.kind === 'lane').map((r) => ({ ...r, cli_usd: r.a!, agent_usd: r.b! }))
  const review = cut.filter((r) => r.kind === 'review').map((r) => ({ ...r, review_usd: r.a! }))
  const flags = cut.filter((r) => r.kind === 'flag').map((r) => ({ ...r, unsplit: r.flag === true }))
  const reviewBy = new Map([...review].map((r) => [`${r.teammate_id}|${r.day}|${r.activity}`, num(r.review_usd)]))
  const unsplitDays = new Set([...flags].filter((r) => r.unsplit).map((r) => `${r.teammate_id}|${r.day}`))
  const totals = new Map<SurfaceKey, { usd: number; reasons: Map<string, number> }>()
  const add = (k: SurfaceKey, usd: number, reason?: string) => {
    const t = totals.get(k) ?? { usd: 0, reasons: new Map() }
    t.usd += usd
    if (reason) t.reasons.set(reason, (t.reasons.get(reason) ?? 0) + usd)
    totals.set(k, t)
  }
  const personDays: SurfacePersonDay[] = []
  const put = (r: { teammate_id: string; day: string; activity: string }, surface: SurfaceKey, usd: number, reason?: string) => {
    if (usd === 0) return
    add(surface, usd, reason)
    personDays.push({ teammateId: r.teammate_id, day: r.day, activity: r.activity, surface, usd })
  }
  const keyOf = (r: { teammate_id: string; day: string; activity: string }) => `${r.teammate_id}|${r.day}|${r.activity}`
  for (const r of [...lane].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))) {
    const k = `${r.teammate_id}|${r.day}`
    const cli = num(r.cli_usd)
    const rev = reviewBy.get(keyOf(r)) ?? 0
    put(r, AGENT_SURFACE, num(r.agent_usd))
    if (cli === 0) continue
    if (unsplitDays.has(k)) put(r, UNSPLIT_KEY, cli, UNSPLIT_APP_DAY)
    // why(invariant): review is read live while the lane may come from the rollup, so after a retag and before the rollup refreshes review can exceed the lane; that day is left unsplit rather than guessed.
    else if (rev > cli + 0.005) put(r, UNSPLIT_KEY, cli, UNSPLIT_STALE)
    else {
      const used = Math.min(rev, cli)
      put(r, REVIEW_SURFACE as CopilotSurface, used)
      put(r, INTERACTIVE_SURFACE, cli - used)
    }
  }
  const order: SurfaceKey[] = [INTERACTIVE_SURFACE, REVIEW_SURFACE as CopilotSurface, AGENT_SURFACE, UNSPLIT_KEY]
  const rows: SpendRow[] = order
    .filter((k) => (totals.get(k)?.usd ?? 0) !== 0)
    .map((k) => {
      const t = totals.get(k)!
      const isSplit = k !== UNSPLIT_KEY
      return {
        key: k,
        label: isSplit ? surfaceLabel(k) : 'Not split by surface',
        dims: { surface: isSplit ? k : null },
        usd: t.usd,
        tokens: 0,
        interactions: 0,
        measured: isSplit,
        unpricedTokens: 0,
        gaps: [...t.reasons].map(([reason, usd]) => ({ reason, usd })).sort((a, b) => a.reason.localeCompare(b.reason)),
        sources: isSplit ? [CAP_KEY[k]] : [CAP_KEY[INTERACTIVE_SURFACE], CAP_KEY[REVIEW_SURFACE as CopilotSurface]],
      }
    })
  return { rows, floor, personDays }
}

export interface SurfaceLine {
  surface: CopilotSurface
  label: string
  cost_usd: string
}

// why(invariant): the priced parts are rounded on their own and interactive takes the remainder of the rounded lane total, so the parts shown add exactly to the total shown.
export function surfaceLinesInCents(cliUsd: number, reviewUsd: number, agentUsd: number): SurfaceLine[] {
  const totalCents = Math.round((cliUsd + agentUsd) * 100)
  // why(invariant): each rounded priced part is capped at what is left of the rounded total, so rounding up twice can never push the parts past the total shown.
  const reviewCents = Math.min(Math.round(reviewUsd * 100), totalCents)
  const agentCents = Math.min(Math.round(agentUsd * 100), totalCents - reviewCents)
  const interactiveCents = totalCents - reviewCents - agentCents
  const lines: Array<[CopilotSurface, number]> = [[INTERACTIVE_SURFACE, interactiveCents], [REVIEW_SURFACE as CopilotSurface, reviewCents], [AGENT_SURFACE, agentCents]]
  return lines.filter(([, c]) => c > 0).map(([surface, c]) => ({ surface, label: surfaceLabel(surface), cost_usd: (c / 100).toFixed(2) }))
}

// why(invariant): one unsplit day leaves the whole split out rather than guessed, so CLI / IDE never carries review or agent money; a project with no review or agent money has nothing to split.
export function surfaceLines(rows: readonly SpendRow[]): SurfaceLine[] | null {
  if (rows.some((r) => r.key === UNSPLIT_KEY)) return null
  const usd = (k: SurfaceKey): number => rows.find((r) => r.key === k)?.usd ?? 0
  const review = usd(REVIEW_SURFACE as CopilotSurface)
  const agent = usd(AGENT_SURFACE)
  if (review <= 0 && agent <= 0) return null
  return surfaceLinesInCents(usd(INTERACTIVE_SURFACE) + review, review, agent)
}

// why(provider): an App-mode day says which surfaces were used and nothing about their money, so the surfaces it names are the only disclosure a person with no priced split has.
export async function spendSurfacesNamed(tx: SpendTx, teammateId: string, window: SpendQuery['window']): Promise<Set<CopilotSurface>> {
  const tools = [...PROVIDER_CAPABILITIES['copilot-code-review'].tools, ...PROVIDER_CAPABILITIES['copilot-coding-agent'].tools]
  const rows = await tx.execute<{ surface: CopilotSurface }>(sql`
    SELECT DISTINCT s AS surface
      FROM v_copilot_surface_daily w, unnest(w.surfaces_used) s
     WHERE w.teammate_id = ${teammateId}::uuid
       AND w.tool = ANY(${sql.param(tools)}::text[])
       AND (w.day::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
       AND (w.day::timestamp AT TIME ZONE 'UTC') < ${window.endIso}::timestamptz`)
  return new Set([...rows].map((r) => r.surface))
}
