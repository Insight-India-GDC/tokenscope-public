import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { readValidated } from '../../../../utils/validated-body'
import { ImportBody, importInstanceUsage } from '../../../../usage/instance-import'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data
  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', undefined, sid)
  const body = await readValidated(event, ImportBody)
  return importInstanceUsage(teammate, sid, body, new Date())
})
