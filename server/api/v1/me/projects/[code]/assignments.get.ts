import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { assignmentCtx, requireAssignmentsOn } from '../../../../../assignments/http'
import { readProjectAssignments } from '../../../../../assignments/project-view'

// why(perf): the project page knows only its code until its own read returns, so its server render reads the assignments card by code, beside the project read, and the page arrives with the card.
export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, (tx) => readProjectAssignments(tx, session, { by: 'code', value: codeParsed.data }, ctx))
})
