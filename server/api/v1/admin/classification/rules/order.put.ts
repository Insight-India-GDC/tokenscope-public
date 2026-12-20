import { defineEventHandler, getHeader } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { readValidated } from '../../../../../utils/validated-body'
import { clientAddress } from '../../../../../utils/client-address'
import { reorderClassificationRules } from '../../../../../classification/rules'
import { ClassificationRuleOrderBody } from '../../../../../../shared/classification/rules'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ClassificationRuleOrderBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const rules = await reorderClassificationRules(tx, body.ids)
    await recordAuditEvent(tx, {
      eventType: 'classification-rules-reordered',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { count: rules.length },
      ipAddress: ip,
      userAgent: ua,
    })
    return { rules }
  })
})
