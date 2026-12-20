import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { classificationHealth } from '../../../../classification/health'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  return await withRequestRls(event, (tx) => classificationHealth(tx, new Date()))
})
