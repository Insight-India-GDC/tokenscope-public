import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { requireFinops } from '../../../../finops/guard'
import { campaignOptions } from '../../../../finops/campaign-audience'
import { campaignClock } from '../../../../finops/campaign-views'
import { namedPeopleOn } from '../../../../finops/opportunities'
import { requestClock } from '../../../../utils/request-clock'
import type { CampaignOptionsBody } from '../../../../../shared/finops/campaigns'

export default defineEventHandler(async (event): Promise<CampaignOptionsBody> => {
  await requireFinops(event)
  const clock = requestClock(event)
  const options = await withRequestRls(event, async (tx) => campaignOptions(tx, clock.now, await namedPeopleOn(tx)))
  return { ...options, clock: campaignClock(clock) }
})
