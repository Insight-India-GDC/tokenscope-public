import { defineEventHandler, createError, getHeader } from 'h3'
import { requireAuth } from '../../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { lockProjectRowAt } from '../../../../../projects/last-manager'
import { unbindRepository } from '../../../../../projects/repo-binding'
import { requestClock } from '../../../../../utils/request-clock'
import { clientAddress } from '../../../../../utils/client-address'

// why(rbac): the project that holds a binding (its managers, or an admin of its region) is the one that may remove it; the binding is matched to the project in the path, so no other project's binding can be reached from here.
export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const bindingId = requireUuidParam(event, 'bindingId', 'binding id')
  const clock = requestClock(event)

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    const lockedAt = await lockProjectRowAt(tx, id, clock.now)
    await assertProjectManagerOrAdmin(event, tx, proj, lockedAt)
    const removed = await unbindRepository(tx, {
      projectId: id,
      bindingId,
      actor: { teammateId: caller.teammateId, ipAddress: clientAddress(event) ?? null, userAgent: getHeader(event, 'user-agent') ?? null },
      at: lockedAt,
    })
    return { removed }
  })
})
