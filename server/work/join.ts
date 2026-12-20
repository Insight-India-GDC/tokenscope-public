import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { WorkSource } from '../../shared/work/stretch'
import { pickStretchForRow, placedFields, type StretchWire } from './place'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface SessionWork {
  manual: ReadonlyMap<string, string>
  stretches: ReadonlyMap<string, readonly StretchWire[]>
}

export async function loadSessionWork(exec: Exec, teammateId: string, convs: readonly string[]): Promise<SessionWork> {
  const ids = sql`${sql.param([...convs])}::text[]`
  const manualRows = await exec.execute<{ csid: string; activity: string }>(sql`
    SELECT claude_session_id AS csid, activity FROM session_assignment
     WHERE teammate_id = ${teammateId}::uuid AND claude_session_id = ANY(${ids}) AND activity IS NOT NULL
  `)
  const stretchRows = await exec.execute<{
    csid: string
    activity: string | null
    use_case: string | null
    work_item: string | null
    source: string
    from_ms: string
  }>(sql`
    SELECT claude_session_id AS csid, activity, use_case, work_item, source,
           floor(extract(epoch FROM ts_from) * 1000)::bigint::text AS from_ms
      FROM work_stretch
     WHERE teammate_id = ${teammateId}::uuid AND claude_session_id = ANY(${ids})
     ORDER BY ts_from, created_at
  `)
  const manual = new Map<string, string>()
  for (const r of manualRows) manual.set(r.csid, r.activity)
  const stretches = new Map<string, StretchWire[]>()
  for (const r of stretchRows) {
    const list = stretches.get(r.csid) ?? []
    list.push({
      activity: r.activity,
      useCase: r.use_case,
      workItem: r.work_item,
      source: r.source as WorkSource,
      fromMs: Number(r.from_ms),
    })
    stretches.set(r.csid, list)
  }
  return { manual, stretches }
}

interface PendingValues {
  claudeSessionId?: string | null
  tsEvent?: unknown
  activity?: string | null
  useCase?: string | null
  workItem?: string | null
  workSource?: string | null
}

export function applySessionWork(pending: readonly { values: PendingValues }[], work: SessionWork): void {
  for (const p of pending) {
    const sid = p.values.claudeSessionId
    if (!sid) continue
    const manual = work.manual.get(sid)
    const ts = p.values.tsEvent instanceof Date ? p.values.tsEvent.getTime() : Number.NaN
    const stretch = pickStretchForRow(work.stretches.get(sid) ?? [], ts)
    if (!stretch) {
      if (manual !== undefined) p.values.activity = manual
      continue
    }
    const f = placedFields(stretch, manual)
    p.values.activity = f.activity
    p.values.useCase = f.useCase
    p.values.workItem = f.workItem
    p.values.workSource = f.workSource
  }
}
