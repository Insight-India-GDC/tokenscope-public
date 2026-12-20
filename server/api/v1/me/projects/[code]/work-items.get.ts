import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { resolveReportWindow } from '../../../../../reporting/params'
import { loadProjectWorkItems, requireWorkItemsProject, WorkItemsQuery } from '../../../../../usage/work-items'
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
    const tx = batchedReads(rtx)
    const project = await requireWorkItemsProject(tx, session, codeParsed.data)
    return await loadProjectWorkItems(tx, project, win)
  }, { isolationLevel: 'repeatable read' })
})
