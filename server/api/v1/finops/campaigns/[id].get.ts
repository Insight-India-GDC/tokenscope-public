import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { finopsIdParam, requireFinops } from '../../../../finops/guard'
import { campaignDetail } from '../../../../finops/campaign-views'
import { requestClock } from '../../../../utils/request-clock'
import type { CampaignDetailBody } from '../../../../../shared/finops/campaigns'

export default defineEventHandler(async (event): Promise<CampaignDetailBody> => {
  await requireFinops(event)
  const id = finopsIdParam(event)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) => campaignDetail(tx, id, clock))
})
