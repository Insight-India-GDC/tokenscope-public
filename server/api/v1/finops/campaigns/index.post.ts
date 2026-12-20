import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requireFinops } from '../../../../finops/guard'
import { CampaignBody, campaignWriter, createCampaign } from '../../../../finops/campaign-store'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'

export default defineEventHandler(async (event): Promise<{ id: string }> => {
  const caller = await requireFinops(event)
  assertSameOrigin(event)
  const input = await readValidated(event, CampaignBody)
  const writer = campaignWriter(event, caller, requestClock(event))
  return await withRequestRls(event, (tx) => createCampaign(tx, input, writer))
})
