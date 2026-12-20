import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { readValidated } from '../../../utils/validated-body'
import { requestClock } from '../../../utils/request-clock'
import { writeCopilotDefaultProject } from '../../../projects/copilot-default-project'
import { CopilotDefaultProjectBody } from '#shared/projects/repo-group'

// why(rbac): a person sets or clears only their own default Copilot project, and only to one they belong to.
export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidated(event, CopilotDefaultProjectBody)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) =>
    writeCopilotDefaultProject(tx as never, {
      teammateId: session.teammateId,
      projectId: body.project_id,
      at: clock.now,
    }),
  )
})
