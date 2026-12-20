import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { lockProjectRowAt } from './last-manager'
import { bindRepositoryByFingerprint, isProjectMember, type BindingActor } from './repo-binding'
import { tagSessionTx } from '../utils/tag-session'
import { sessionTagXactLock } from '../db/advisory-lock'
import { lockArchiveFloor } from '../usage/archive-guard'
import type { RepoGroupBindResult } from '../../shared/projects/repo-group'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const ACTOR_SYSTEM = 'home-repo-group'

function problem(status: 403 | 404, title: string, detail: string) {
  return createError({
    statusCode: status,
    statusMessage: title,
    data: {
      type: `https://tokenscope.example.com/errors/${status === 404 ? 'not-found' : 'not-yours'}`,
      title,
      status,
      detail,
    },
  })
}

// why(rbac): the person places only their own sessions, and only into a project they belong to at the post-lock instant; a session counts only when one of THEIR devices reported this repository for it, so a client cannot bind a repository by naming sessions from another one. The bind runs first and in the same transaction, so a repository already bound elsewhere refuses the whole action and nothing is placed.
export async function bindRepoGroup(
  tx: Tx,
  args: {
    teammateId: string
    projectId: string
    fingerprint: string
    sessionIds: string[]
    actor: BindingActor
    at: string
  },
): Promise<RepoGroupBindResult> {
  const projects = await tx.execute<{ code: string }>(
    sql`SELECT code FROM project WHERE id = ${args.projectId}::uuid LIMIT 1`,
  )
  const project = [...projects][0]
  if (!project)
    throw problem(404, 'Project not found', 'No such project, or you are not a member of it.')
  // why(invariant): the archive floor, then each session's tag lock in a fixed order, then the project row: the order tagSessionTx takes them in, so this and a concurrent tag never wait on each other in a circle.
  await lockArchiveFloor(tx as never)
  const ids = [...new Set(args.sessionIds)].sort()
  for (const sessionId of ids) await tx.execute(sessionTagXactLock(sessionId, args.teammateId))
  const at = await lockProjectRowAt(
    tx as unknown as Parameters<typeof lockProjectRowAt>[0],
    args.projectId,
    args.at,
  )
  if (!(await isProjectMember(tx, args.teammateId, args.projectId, at))) {
    throw problem(404, 'Project not found', 'No such project, or you are not a member of it.')
  }

  const reported = await tx.execute<{ session_id: string }>(sql`
    SELECT DISTINCT sir.claude_session_id AS session_id
      FROM session_instance_report sir
      JOIN instance_attestation ia ON ia.instance_id = sir.instance_id
     WHERE ia.teammate_id = ${args.teammateId}::uuid
       AND sir.repo_fingerprint = ${args.fingerprint}
       AND sir.claude_session_id = ANY(${sql.param(ids)}::text[])`)
  const found = new Set([...reported].map((r) => r.session_id))
  const missing = ids.filter((i) => !found.has(i))
  if (missing.length > 0) {
    throw problem(
      403,
      'Some sessions are not from this repository',
      `${missing.length} selected ${missing.length === 1 ? 'session is' : 'sessions are'} not yours or not from this repository. Nothing was changed: refresh and try again.`,
    )
  }

  const bound = await bindRepositoryByFingerprint(tx, {
    projectId: args.projectId,
    fingerprint: args.fingerprint,
    actor: args.actor,
    at,
  })
  let placed = 0
  for (const sessionId of ids) {
    // why(invariant): the offer was drawn when the page loaded; a session the person tagged, set to no project or dismissed since is answered, so it is re-read under its tag lock (taken above) and left as they answered it.
    const [answered] = await tx.execute<{ answered: boolean }>(sql`
      SELECT (project_id IS NOT NULL OR no_project OR dismissed_at IS NOT NULL) AS answered
        FROM session_assignment
       WHERE claude_session_id = ${sessionId} AND teammate_id = ${args.teammateId}::uuid
       LIMIT 1`)
    if (answered?.answered) continue
    placed += 1
    await tagSessionTx(
      tx,
      args.teammateId,
      sessionId,
      { setProject: true, projectVal: args.projectId, setActivity: false, activityVal: null },
      { actorSystem: ACTOR_SYSTEM },
    )
  }
  return { bound: bound.created, project_code: project.code, placed_sessions: placed }
}
