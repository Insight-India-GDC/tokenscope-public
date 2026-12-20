import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'

const Query = z.object({
  region_id: z.string().uuid().optional(),
})

interface Row extends Record<string, unknown> {
  id: string
  region_id: string | null
  label: string
  is_standard: boolean
  sort_order: number
  is_active: boolean
  part: string | null
  scope: 'global' | 'region'
}

interface UseCaseRow extends Record<string, unknown> {
  id: string
  activity_type_id: string
  region_id: string | null
  label: string
  is_standard: boolean
  sort_order: number
  is_active: boolean
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)

  // why(rbac): a region admin is forced to their own region so a stray query param cannot widen the view.
  const isRegionBoundAdmin = caller.role === 'admin'
  const regionId = isRegionBoundAdmin
    ? caller.regionId
    : (query.region_id ?? caller.regionId)

  await requireRegionScope(event, regionId)

  const { rows, useCases } = await withRequestRls(event, async (tx) => ({
    rows: await tx.execute<Row>(sql`
      SELECT id::text AS id,
             region_id::text AS region_id,
             label,
             is_standard,
             sort_order,
             is_active,
             part,
             CASE WHEN region_id IS NULL THEN 'global' ELSE 'region' END AS scope
        FROM activity_type
       WHERE (region_id IS NULL OR region_id = ${regionId}::uuid)
         AND superseded_by IS NULL
       ORDER BY (region_id IS NOT NULL), sort_order, lower(label)
    `),
    useCases: await tx.execute<UseCaseRow>(sql`
      SELECT id::text AS id,
             activity_type_id::text AS activity_type_id,
             region_id::text AS region_id,
             label,
             is_standard,
             sort_order,
             is_active
        FROM activity_use_case
       WHERE region_id IS NULL OR region_id = ${regionId}::uuid
       ORDER BY (region_id IS NOT NULL), sort_order, lower(label)
    `),
  }))

  const useCasesByActivity = new Map<string, UseCaseRow[]>()
  for (const u of useCases) {
    const list = useCasesByActivity.get(u.activity_type_id) ?? []
    list.push(u)
    useCasesByActivity.set(u.activity_type_id, list)
  }

  return {
    region_id: regionId,
    activity_types: [...rows].map((r) => ({
      id: r.id,
      region_id: r.region_id,
      label: r.label,
      is_standard: r.is_standard,
      sort_order: Number(r.sort_order),
      is_active: r.is_active,
      part: r.part,
      scope: r.scope,
      use_cases: (useCasesByActivity.get(r.id) ?? []).map((u) => ({
        id: u.id,
        region_id: u.region_id,
        label: u.label,
        is_standard: u.is_standard,
        sort_order: Number(u.sort_order),
        is_active: u.is_active,
        scope: u.region_id === null ? 'global' : ('region' as 'global' | 'region'),
      })),
    })),
  }
})
