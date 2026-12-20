import { defineEventHandler, getHeader } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { readValidated } from '../../../../utils/validated-body'
import { requestClock } from '../../../../utils/request-clock'
import { clientAddress } from '../../../../utils/client-address'
import { bindRepoGroup } from '../../../../projects/repo-group-bind'
import { RepoGroupBindBody } from '#shared/projects/repo-group'

// why(rbac): the caller acts only on their own waiting sessions and only for a project they belong to; the service re-checks both inside the transaction.
export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidated(event, RepoGroupBindBody)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) =>
    bindRepoGroup(tx as never, {
      teammateId: session.teammateId,
      projectId: body.project_id,
      fingerprint: body.repo_fingerprint,
      sessionIds: body.session_ids,
      actor: {
        teammateId: session.teammateId,
        ipAddress: clientAddress(event) ?? null,
        userAgent: getHeader(event, 'user-agent') ?? null,
      },
      at: clock.now,
    }),
  )
})
