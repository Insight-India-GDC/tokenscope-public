import { sql } from 'drizzle-orm'
import { byUsdDesc, foldGroups, isPartialDay, readFloor, readGroups, type SpendTx } from './core'
import type { SpendQuery, SpendResult } from './types'

const DAY = sql`(u.ts_event AT TIME ZONE 'UTC')::date::text`
const PROJECT = sql`u.project_id::text`
const NONE = '__no_project'

const empty = async (tx: SpendTx, q: SpendQuery): Promise<SpendResult> => ({ rows: [], floor: await readFloor(tx, q.window, q.archivedThrough) })
const noProjects = (q: SpendQuery): boolean => q.scope.projectIds != null && q.scope.projectIds.length === 0

export async function spendDaily(tx: SpendTx, q: SpendQuery): Promise<SpendResult> {
  if (noProjects(q)) return empty(tx, q)
  const byProject = q.scope.projectIds != null
  const [raw, floor] = await Promise.all([
    readGroups(tx, q, byProject ? { project: PROJECT, day: DAY } : { day: DAY }),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const rows = foldGroups(raw, (g) => ({
    key: byProject ? `${g.dims.project ?? NONE}\u0000${g.dims.day}` : `${g.dims.day}`,
    label: `${g.dims.day}`,
    dims: byProject ? { project: g.dims.project, day: g.dims.day } : { day: g.dims.day },
  }))
  for (const r of rows) if (isPartialDay(r.dims.day ?? '', q.clock)) r.partial = true
  rows.sort((a, b) => (a.dims.project ?? '').localeCompare(b.dims.project ?? '') || (a.dims.day ?? '').localeCompare(b.dims.day ?? ''))
  return { rows, floor }
}

export async function spendByProject(tx: SpendTx, q: SpendQuery): Promise<SpendResult> {
  if (noProjects(q)) return empty(tx, q)
  const [raw, floor] = await Promise.all([readGroups(tx, q, { project: PROJECT }), readFloor(tx, q.window, q.archivedThrough)])
  const rows = foldGroups(raw, (g) => ({
    key: g.dims.project ?? NONE,
    label: g.dims.project ?? 'No project',
    dims: { project: g.dims.project },
  })).sort(byUsdDesc)
  return { rows, floor }
}
