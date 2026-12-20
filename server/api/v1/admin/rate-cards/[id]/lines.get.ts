import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import type { RateCardLine, RateCardLinesResponse } from '../../../../../../shared/admin/rate-card-line-table'

interface Row extends Record<string, unknown> {
  unit: string | null
  unit_qty: string | null
  unit_cost_usd: string | null
  model: string | null
}

export default defineEventHandler(async (event): Promise<RateCardLinesResponse> => {
  const caller = await requireRole(event, 'admin')
  const id = requireUuidParam(event, 'id', 'rate-card id')
  // why(rls): RLS is inert on the owner connection; this region clamp, the list's own, is the live gate.
  const regionUnbounded = isPlatformAdmin(caller.role)

  const rows = await withRequestRls(event, async (tx) => {
    const data = await tx.execute<Row>(sql`
      SELECT rl.unit,
             trim_scale(rl.unit_qty)::text AS unit_qty,
             rl.unit_cost_usd::text AS unit_cost_usd,
             rl.model
        FROM rate_card rc
        LEFT JOIN rate_line rl ON rl.rate_card_id = rc.id
       WHERE rc.id = ${id}::uuid
         AND (${regionUnbounded} OR rc.region_id IS NULL OR rc.region_id = ${caller.regionId}::uuid)
       ORDER BY rl.model NULLS LAST, rl.unit
    `)
    return [...data]
  })

  // why(security): a card outside the caller's region answers as not found, so a region admin cannot probe ids.
  if (rows.length === 0) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Rate card not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'Rate card not found',
        status: 404,
        detail: 'No rate card matches the supplied id.',
      },
    })
  }

  const lines: RateCardLine[] = []
  for (const r of rows) {
    if (r.unit === null || r.unit_qty === null || r.unit_cost_usd === null) continue
    lines.push({ unit: r.unit, unit_qty: r.unit_qty, unit_cost_usd: r.unit_cost_usd, model: r.model })
  }
  return { rate_card_id: id, lines }
})
