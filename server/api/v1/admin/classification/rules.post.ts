import { defineEventHandler, getHeader } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { clientAddress } from '../../../../utils/client-address'
import { createClassificationRule } from '../../../../classification/rules'
import { ClassificationRuleBody } from '../../../../../shared/classification/rules'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ClassificationRuleBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const rule = await createClassificationRule(tx, caller.regionId, caller.teammateId, body)
    await recordAuditEvent(tx, {
      eventType: 'classification-rule-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'classification-rule',
      subjectId: rule.id,
      payload: { after: rule },
      ipAddress: ip,
      userAgent: ua,
    })
    return rule
  })
})
