import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { WorkSource } from '../../shared/work/stretch'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface StretchWire {
  activity: string | null
  useCase: string | null
  workItem: string | null
  source: WorkSource
  fromMs: number
}

export interface PlacedFields {
  activity: string | null
  useCase: string | null
  workItem: string | null
  workSource: WorkSource
}

export function pickStretchForRow(sortedAsc: readonly StretchWire[], tsMs: number): StretchWire | undefined {
  for (let i = sortedAsc.length - 1; i >= 0; i--) {
    if (sortedAsc[i]!.fromMs <= tsMs) return sortedAsc[i]
  }
  return undefined
}

export function placedFields(stretch: StretchWire, manualActivity: string | null | undefined): PlacedFields {
  const keepStretch = stretch.source === 'person' || !manualActivity
  return {
    activity: keepStretch ? stretch.activity : manualActivity!,
    useCase: keepStretch ? stretch.useCase : null,
    workItem: stretch.workItem,
    workSource: stretch.source,
  }
}

export async function manualActivityOf(exec: Exec, teammateId: string, sessionId: string): Promise<string | null> {
  const [row] = await exec.execute<{ activity: string | null }>(sql`
    SELECT activity FROM session_assignment
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid
  `)
  return row?.activity ?? null
}

export async function placeStretchOnRows(
  exec: Exec,
  teammateId: string,
  sessionId: string,
  from: Date,
  fields: PlacedFields,
): Promise<number> {
  const rows = await exec.execute<{ id: string }>(sql`
    UPDATE attribution_record
       SET work_item = ${fields.workItem}, work_source = ${fields.workSource},
           activity = ${fields.activity}, use_case = ${fields.useCase}, ts_recorded = now()
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid
       AND ts_event >= ${from.toISOString()}::timestamptz
    RETURNING id::text AS id
  `)
  return rows.length
}
