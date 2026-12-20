import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { assertInstanceLive, loadInstance } from '../../../../auth/instance-lifecycle'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { WorkSourcePreferenceBody } from '../../../../../shared/work/stretch'
import { setWorkSourcePreference, workSettingsResponse } from '../../../../work/settings'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', undefined, sid)
  const body = await readValidated(event, WorkSourcePreferenceBody)

  return withMachineRls(teammate, async (tx) => {
    const row = await loadInstance(tx, sid, { lock: true })
    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }
    assertInstanceLive(row)
    await setWorkSourcePreference(tx as never, teammate.teammateId, body)
    await recordAuditEvent(tx as never, {
      eventType: 'work-source-preference-changed',
      actorTeammateId: teammate.teammateId,
      actorSystem: 'instance-work',
      subjectKind: 'teammate',
      subjectId: teammate.teammateId,
      payload: { after: body, ...(teammate.clientId ? { client_id: teammate.clientId } : {}) },
    })
    return workSettingsResponse(tx as never, teammate.teammateId, teammate.regionId)
  })
})
