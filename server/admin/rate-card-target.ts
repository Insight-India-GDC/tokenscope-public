import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRegionScope, requireRegionScopeOrNotFound } from '../auth/rbac'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { withRequestRls } from '../db/request-rls'
import { isPlatformAdmin } from '../../shared/auth/roles'
import { badRequest } from './rate-card-draft'

export interface RateCardTarget {
  regionId: string | null
  couId: string | null
}

const buNotFound = () =>
  createError({
    statusCode: 404,
    statusMessage: 'Business Unit not found',
    data: {
      type: 'https://tokenscope.example.com/errors/not-found',
      title: 'Business Unit not found',
      status: 404,
      detail: 'No live Business Unit matches the supplied id.',
    },
  })

// why(security): who may write or preview a card follows the card's region: an organisation card needs an Admin, a region or Business Unit card the region's admin. A Business Unit outside the caller's region reads as not found, so its id is not confirmed to them.
export async function resolveRateCardTarget(
  event: H3Event,
  role: string,
  body: { region_id?: string | null; cou_id?: string | null },
): Promise<RateCardTarget> {
  // why(invariant): Postgres returns ids in lower case and the preview compares them as strings, so an upper-case id must not read as another scope.
  let regionId = body.region_id?.toLowerCase() ?? null
  const couId = body.cou_id?.toLowerCase() ?? null

  if (couId !== null) {
    const unit = await withRequestRls(event, async (tx) => {
      const rows = await tx.execute<{ region_id: string }>(sql`
        SELECT region_id::text AS region_id FROM org_unit
         WHERE id = ${couId}::uuid AND is_cost_owning_unit AND retired_at IS NULL
         LIMIT 1
      `)
      return [...rows][0]
    })
    if (!unit) throw buNotFound()
    await requireRegionScopeOrNotFound(event, unit.region_id, buNotFound())
    if (regionId !== null && regionId !== unit.region_id) {
      badRequest('The Business Unit is in another region than the one given; leave the region out or give its own.')
    }
    regionId = unit.region_id
    return { regionId, couId }
  }

  if (regionId === null) {
    if (!isPlatformAdmin(role)) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: 'A global rate card requires an Admin.',
        },
      })
    }
  } else {
    await requireRegionScope(event, regionId)
  }
  return { regionId, couId: null }
}

// why(invariant): the unit is checked again, and held, in the transaction that writes the card, so a unit retired or stripped of its costs after the first check never gets a card, and two creates for one unit take turns choosing the version.
export async function lockBusinessUnit(tx: PostgresJsDatabase<typeof schema>, couId: string, regionId: string): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM org_unit
     WHERE id = ${couId}::uuid AND region_id = ${regionId}::uuid AND is_cost_owning_unit AND retired_at IS NULL
     FOR NO KEY UPDATE
  `)
  if (![...rows][0]) throw buNotFound()
}
