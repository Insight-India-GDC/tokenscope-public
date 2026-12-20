import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requireFinops } from '../../../../finops/guard'
import { addAnnotation, campaignWriter } from '../../../../finops/campaign-store'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'
import { AnnotationInput } from '../../../../../shared/schemas/finops-campaign'
import type { CampaignAnnotation } from '../../../../../shared/finops/campaigns'

export default defineEventHandler(async (event): Promise<CampaignAnnotation> => {
  const caller = await requireFinops(event)
  assertSameOrigin(event)
  const input = await readValidated(event, AnnotationInput)
  const writer = campaignWriter(event, caller, requestClock(event))
  return await withRequestRls(event, (tx) => addAnnotation(tx, input, writer))
})
