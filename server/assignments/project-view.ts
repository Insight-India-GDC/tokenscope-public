import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { Session } from '../auth/rbac'
import { mayAssignAnyone, runsProject } from './authority'
import { projectAssignmentLines, type ProjectAssignmentLine } from './read'
import { problem } from './service'

type Tx = Parameters<typeof runsProject>[0]

export interface ProjectAssignmentsView {
  projectId: string
  lines: ProjectAssignmentLine[]
  more: boolean
  canAssign: boolean
  runsProject: boolean
  projectEnded: boolean
}

// why(invariant): the project page's assignments card, read by project id or by code; both routes answer the same, and only this project's people, its managers or an admin may see it.
export async function readProjectAssignments(
  tx: Tx,
  session: Session,
  project: { by: 'id' | 'code'; value: string },
  ctx: { at: string; today: string },
): Promise<ProjectAssignmentsView> {
  const match = project.by === 'id' ? sql`p.id = ${project.value}::uuid` : sql`p.code = ${project.value}`
  const [p] = await tx.execute<{ id: string; member: boolean; ended: boolean }>(sql`
    SELECT p.id,
           EXISTS (SELECT 1 FROM project_assignment pa
                    WHERE pa.project_id = p.id AND pa.teammate_id = ${session.teammateId}::uuid
                      AND pa.effective @> ${ctx.at}::timestamptz) AS member,
           (p.end_date IS NOT NULL AND p.end_date <= ${ctx.at}::timestamptz) AS ended
      FROM project p WHERE ${match}`)
  if (!p) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
  const runs = await runsProject(tx, session, p.id, ctx.at)
  if (!p.member && !runs) {
    // why(security): by code, a refusal reads as no such project, so a guessed code does not reveal that a project exists; an id is not guessable and keeps its 403.
    if (project.by === 'code') throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    throw problem(403, 'Forbidden', "Only this project's people, its managers or an admin can see its assignments.")
  }
  const { lines, more } = await projectAssignmentLines(tx, p.id, ctx.today)
  return {
    projectId: p.id,
    lines,
    more,
    canAssign: await mayAssignAnyone(tx, session),
    runsProject: runs,
    projectEnded: p.ended,
  }
}
