import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { isProjectMember } from './repo-binding'
import type { CopilotDefaultProject } from '../../shared/projects/repo-group'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface Row extends Record<string, unknown> {
  id: string
  code: string
  name: string
  set_at: string
}

// why(rbac): scoped to the caller's own row by teammate_id in the SQL, never by RLS.
export async function readCopilotDefaultProject(
  tx: Tx,
  teammateId: string,
): Promise<CopilotDefaultProject> {
  const rows = await tx.execute<Row>(sql`
    SELECT p.id::text AS id, p.code, p.display_name AS name,
           to_char(d.set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS set_at
      FROM copilot_default_project d
      JOIN project p ON p.id = d.project_id
     WHERE d.teammate_id = ${teammateId}::uuid`)
  const r = [...rows][0]
  return r
    ? { project: { id: r.id, code: r.code, name: r.name }, set_at: r.set_at }
    : { project: null, set_at: null }
}

// why(rbac): a person's default Copilot project is one they belong to now, so a day placed by it keeps the membership gate placement already applies; null clears it, and a person who later leaves the project simply stops being placed there.
export async function writeCopilotDefaultProject(
  tx: Tx,
  args: { teammateId: string; projectId: string | null; at: string },
): Promise<CopilotDefaultProject> {
  const before = await readCopilotDefaultProject(tx, args.teammateId)
  const audit = (after: string | null) =>
    recordAuditEvent(tx, {
      eventType: 'copilot-default-project-set',
      actorTeammateId: args.teammateId,
      actorSystem: null,
      subjectKind: 'teammate',
      subjectId: args.teammateId,
      payload: { before: { project_id: before.project?.id ?? null }, after: { project_id: after } },
    })
  if (args.projectId === null) {
    await tx.execute(
      sql`DELETE FROM copilot_default_project WHERE teammate_id = ${args.teammateId}::uuid`,
    )
    await audit(null)
    return { project: null, set_at: null }
  }
  if (!(await isProjectMember(tx, args.teammateId, args.projectId, args.at))) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Project not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'Project not found',
        status: 404,
        detail: 'No such project, or you are not a member of it.',
      },
    })
  }
  await tx.execute(sql`
    INSERT INTO copilot_default_project (teammate_id, project_id, set_at)
    VALUES (${args.teammateId}::uuid, ${args.projectId}::uuid, ${args.at}::timestamptz)
    ON CONFLICT (teammate_id) DO UPDATE SET project_id = EXCLUDED.project_id, set_at = EXCLUDED.set_at`)
  await audit(args.projectId)
  return await readCopilotDefaultProject(tx, args.teammateId)
}
