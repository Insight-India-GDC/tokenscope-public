import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { finopsIdParam, requireFinops } from '../../../../finops/guard'
import { campaignWriter, updateCampaign, type CampaignField } from '../../../../finops/campaign-store'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'
import { CampaignPatch } from '../../../../../shared/schemas/finops-campaign'

export default defineEventHandler(async (event): Promise<{ id: string; changed: CampaignField[] }> => {
  const caller = await requireFinops(event)
  assertSameOrigin(event)
  const id = finopsIdParam(event)
  const patch = await readValidated(event, CampaignPatch)
  const writer = campaignWriter(event, caller, requestClock(event))
  return await withRequestRls(event, (tx) => updateCampaign(tx, id, patch, writer))
})
