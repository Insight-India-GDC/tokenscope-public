import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { finopsIdParam, requireFinops } from '../../../../../finops/guard'
import { archiveCampaign, campaignWriter } from '../../../../../finops/campaign-store'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<{ id: string; archivedAt: string }> => {
  const caller = await requireFinops(event)
  assertSameOrigin(event)
  const id = finopsIdParam(event)
  const writer = campaignWriter(event, caller, requestClock(event))
  return await withRequestRls(event, (tx) => archiveCampaign(tx, id, writer))
})
