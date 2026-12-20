import { createError, defineEventHandler, getHeader, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { clientAddress } from '../../../../../utils/client-address'
import { deleteClassificationRule } from '../../../../../classification/rules'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid rule id',
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: 'Invalid rule id',
        status: 400,
        detail: 'Expected a canonical UUID in the URL path.',
      },
    })
  }
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const removed = await deleteClassificationRule(tx, id.data)
    await recordAuditEvent(tx, {
      eventType: 'classification-rule-deleted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'classification-rule',
      subjectId: removed.id,
      payload: { before: removed },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id: removed.id, deleted: true }
  })
})
