import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'

interface Row extends Record<string, unknown> {
  id: string
  key: string
  name: string
  description: string | null
  is_standard: boolean
  items: { label: string; description: string | null; rolls_up_to: string }[]
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const rows = await withRequestRls(event, (tx) =>
    tx.execute<Row>(sql`
      SELECT p.id::text AS id, p.key, p.name, p.description, p.is_standard,
             COALESCE((SELECT json_agg(json_build_object('label', i.label, 'description', i.description, 'rolls_up_to', at.label)
                                       ORDER BY i.sort_order, lower(i.label))
                         FROM activity_preset_item i JOIN activity_type at ON at.id = i.rolls_up_to
                        WHERE i.preset_id = p.id), '[]'::json) AS items
        FROM activity_preset p
       ORDER BY p.is_standard DESC, p.name
    `),
  )
  return { presets: [...rows] }
})
