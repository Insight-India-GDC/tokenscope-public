import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { resolveProjectReportsAdmission } from '../../../../../reporting/project-depth'
import { resolveReportWindow } from '../../../../../reporting/params'
import { loadProjectWorkItems, WorkItemsQuery } from '../../../../../usage/work-items'
import { requestClock } from '../../../../../utils/request-clock'
import { getValidated } from '../../../../../utils/validated-body'
import type { WorkItemsResponse } from '../../../../../../shared/work/report'

export default defineEventHandler(async (event): Promise<WorkItemsResponse> => {
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidated(event, WorkItemsQuery)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  return await withRequestRls(event, async (rtx) => {
    const grants = await resolveReportGrants(event, rtx, session)
    const admission = await resolveProjectReportsAdmission(rtx, session, grants, codeParsed.data)
    return await loadProjectWorkItems(batchedReads(rtx), { id: admission.project.id }, win)
  }, { isolationLevel: 'repeatable read' })
})
