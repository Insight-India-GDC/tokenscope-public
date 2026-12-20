import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../../db/request-rls'
import { batchedReads } from '../../../../../../db/batched-reads'
import { resolveProjectReportsAdmission } from '../../../../../../reporting/project-depth'
import { resolveReportWindow } from '../../../../../../reporting/params'
import { loadWorkItemDetail, WorkItemsQuery } from '../../../../../../usage/work-items'
import { requestClock } from '../../../../../../utils/request-clock'
import { getValidated } from '../../../../../../utils/validated-body'
import { WORK_ITEM_MAX } from '../../../../../../../shared/work/stretch'
import { displayText } from '../../../../../../../shared/schemas/display-text'
import type { WorkItemDetail } from '../../../../../../../shared/work/report'

const ItemQuery = WorkItemsQuery.extend({ item: displayText(WORK_ITEM_MAX, { trim: true }) })

export default defineEventHandler(async (event): Promise<WorkItemDetail> => {
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidated(event, ItemQuery)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  return await withRequestRls(event, async (rtx) => {
    const grants = await resolveReportGrants(event, rtx, session)
    const admission = await resolveProjectReportsAdmission(rtx, session, grants, codeParsed.data)
    const detail = await loadWorkItemDetail(batchedReads(rtx), { id: admission.project.id }, win, query.item, clock.settledThrough)
    if (!detail) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Work item not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Work item not found',
          status: 404,
          detail: 'No spend on this work item in this project and period.',
        },
      })
    }
    return detail
  }, { isolationLevel: 'repeatable read' })
})
