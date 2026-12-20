import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../db/request-rls'
import { finopsRegion, requireFinops } from '../../../finops/guard'
import { opportunities } from '../../../finops/opportunities'
import { requestClock } from '../../../utils/request-clock'
import type { OpportunitiesBody } from '../../../../shared/finops/opportunities'

export default defineEventHandler(async (event): Promise<OpportunitiesBody> => {
  await requireFinops(event)
  const regionId = await finopsRegion(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => (await opportunities(tx, clock, regionId)).body)
})
