import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { myCampaigns } from '../../../finops/campaign-views'
import { requestClock } from '../../../utils/request-clock'
import type { MyCampaignsBody } from '../../../../shared/finops/campaigns'

export default defineEventHandler(async (event): Promise<MyCampaignsBody> => {
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) => myCampaigns(tx, session.teammateId, clock))
})
