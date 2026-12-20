import { createError, getRouterParam, type H3Event } from 'h3'
import { z } from 'zod'
import { requireRole } from '../auth/rbac'
import type { Session } from '../utils/auth'
import { isUuid } from '../utils/uuid'
import { getValidated } from '../utils/validated-body'

// why(rbac): every FinOps route admits the finops role and Admins through this one guard, the server half of canViewFinops.
export async function requireFinops(event: H3Event): Promise<Session> {
  return await requireRole(event, 'finops')
}

const ScopeQuery = z.object({ region: z.string().uuid().optional() })

export async function finopsRegion(event: H3Event): Promise<string | null> {
  return (await getValidated(event, ScopeQuery)).region ?? null
}

export function finopsIdParam(event: H3Event): string {
  const id = getRouterParam(event, 'id')
  if (!isUuid(id))
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      data: { detail: 'The id is not a valid id.' },
    })
  return id
}

export function finopsNotFound(what: string): never {
  throw createError({
    statusCode: 404,
    statusMessage: 'Not Found',
    data: { detail: `That ${what} was not found.` },
  })
}

export function namesOff(): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      detail:
        'Named people are turned off for FinOps in this organisation, so no person can be opened.',
    },
  })
}
