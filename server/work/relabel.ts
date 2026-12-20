import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { STRETCH_MAX_PERSON_BACKDATE_MS } from '../../shared/work/stretch'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): a session the person used in the last week is relabelled whole, from its first row, as tag_session relabels the same rows; one that ended before the week is refused. Later stretches take the activity too (their work items kept), so a row that arrives late is placed as the person said, and the person stretch at the session's start outranks what came before it. Written under the session lock the caller holds.
export async function relabelSessionAsPerson(
  tx: Tx,
  teammateId: string,
  sessionId: string,
  activity: string,
  now: Date,
): Promise<{ rows: number; from: string }> {
  const cutoff = new Date(now.getTime() - STRETCH_MAX_PERSON_BACKDATE_MS).toISOString()
  const [start] = await tx.execute<{ from_ts: string | null; recent: boolean }>(sql`
    SELECT to_char(MIN(ts_event) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS from_ts,
           COALESCE(MAX(ts_event) >= ${cutoff}::timestamptz, false) AS recent
      FROM attribution_record
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid`)
  if (!start?.from_ts || !start.recent) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Too old to relabel',
      data: { detail: 'The session ended more than 7 days ago, so its activity can no longer be relabelled.' },
    })
  }
  const from = start.from_ts
  const rows = await tx.execute<{ id: string }>(sql`
    UPDATE attribution_record
       SET activity = ${activity}, use_case = NULL, work_source = 'person', ts_recorded = now()
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid
    RETURNING id::text AS id`)
  await tx.execute(sql`
    UPDATE work_stretch SET activity = ${activity}, use_case = NULL, source = 'person'
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid AND ts_from >= ${from}::timestamptz`)
  await tx.execute(sql`
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from, created_at)
    SELECT ${teammateId}::uuid, ${sessionId}, ${activity}, NULL,
           (SELECT ws.work_item FROM work_stretch ws
             WHERE ws.claude_session_id = ${sessionId} AND ws.teammate_id = ${teammateId}::uuid AND ws.ts_from <= ${from}::timestamptz
             ORDER BY ws.ts_from DESC, ws.created_at DESC LIMIT 1),
           'person', ${from}::timestamptz, clock_timestamp()`)
  return { rows: rows.length, from }
}
