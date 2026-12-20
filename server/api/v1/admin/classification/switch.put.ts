import { defineEventHandler, getHeader } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { clientAddress } from '../../../../utils/client-address'
import {
  applyClassificationSwitch,
  readClassificationSwitch,
} from '../../../../classification/switch'
import { ClassificationSwitchBody } from '../../../../../shared/classification/rules'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ClassificationSwitchBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const now = new Date()

  return await withRequestRls(event, async (tx) => {
    const before = await readClassificationSwitch(tx, now)
    await applyClassificationSwitch(tx, body, caller.teammateId)
    const after = await readClassificationSwitch(tx, now)
    await recordAuditEvent(tx, {
      eventType: 'classification-switch-changed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { action: body.action, before, after },
      ipAddress: ip,
      userAgent: ua,
    })
    return after
  })
})
