import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { importStatus } from '../../../../usage/instance-import'

export default defineEventHandler(async (event) => {
  const parsed = z.string().uuid().safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', undefined, parsed.data)
  return importStatus(teammate, parsed.data)
})
