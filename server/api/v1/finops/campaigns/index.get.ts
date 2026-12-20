import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { requireFinops } from '../../../../finops/guard'
import { campaignList } from '../../../../finops/campaign-views'
import { requestClock } from '../../../../utils/request-clock'
import type { CampaignListBody } from '../../../../../shared/finops/campaigns'

export default defineEventHandler(async (event): Promise<CampaignListBody> => {
  await requireFinops(event)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) => campaignList(tx, clock))
})
