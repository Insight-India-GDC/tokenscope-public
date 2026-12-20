import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sessionTagXactLock } from '../db/advisory-lock'

type Db = PostgresJsDatabase<Record<string, unknown>>

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// why(invariant): the repo fingerprint reaches the session report so Home can group waiting sessions by repository: it fills this instance's report only while empty, so a stretch from another checkout never moves where the session ran, and a session no instance has reported (Copilot sends no session report) is recorded for this instance; a session another instance reported gets no second row, so the joiner's one-report-per-session re-pointing is unchanged.
// The same rule serves a detection stretch and a Copilot usage record that carries the fingerprint.
export async function fillSessionRepo(
  db: Db,
  teammateId: string,
  instanceId: string | undefined,
  sessionId: string,
  repo: string | null | undefined,
): Promise<void> {
  if (!instanceId || !repo) return
  const updated = await db.execute(sql`
    UPDATE session_instance_report SET repo_fingerprint = COALESCE(repo_fingerprint, ${repo})
     WHERE instance_id = ${instanceId}::uuid AND claude_session_id = ${sessionId}
    RETURNING 1
  `)
  if (updated.length > 0 || !SESSION_UUID.test(sessionId)) return
  // why(invariant): the joiner and a /work call from another instance can record the same session at once, and the key includes the instance, so the existence check and the insert run under the session's tag lock: the second sees the first's row and adds none. It is the lock /work already holds before the instance row, so every path takes the session lock first and none can deadlock on the row.
  await db.transaction(async (tx) => {
    await tx.execute(sessionTagXactLock(sessionId, teammateId))
    await tx.execute(sql`
      INSERT INTO session_instance_report (claude_session_id, instance_id, repo_fingerprint)
      SELECT ${sessionId}, ${instanceId}::uuid, ${repo}
       WHERE NOT EXISTS (SELECT 1 FROM session_instance_report WHERE claude_session_id = ${sessionId})
      ON CONFLICT (claude_session_id, instance_id) DO NOTHING
    `)
  })
}
