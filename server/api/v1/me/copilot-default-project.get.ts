import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { readCopilotDefaultProject } from '../../../projects/copilot-default-project'
import { detectionSwitchFor, workSourceSettings } from '../../../work/settings'

// why(invariant): `available` follows the organisation switch for the caller's region, so the page offers the setting only while placement would use it.
export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    const current = await readCopilotDefaultProject(tx as never, session.teammateId)
    const settings = await workSourceSettings(
      tx as never,
      session.teammateId,
      session.regionId,
      new Date(clock.now),
    )
    const { switchValue } = await detectionSwitchFor(tx as never, session.regionId)
    const waiting = switchValue === 1 && !settings.detection.org_on
    return {
      ...current,
      available: settings.detection.org_on,
      turns_on: waiting ? settings.detection.on_from : null,
    }
  })
})
