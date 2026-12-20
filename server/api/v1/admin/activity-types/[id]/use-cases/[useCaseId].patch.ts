import { defineEventHandler, createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../../../utils/validated-body'
import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { requireActivityScope } from '../../../../../../auth/activity-scope'
import { withRequestRls } from '../../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../../db/audit'
import { pgErrorCode } from '../../../../../../db/pg-error'
import { displayText } from '#shared/schemas/display-text'
import { USE_CASE_LABEL_MAX } from '#shared/work/stretch'
import { clientAddress } from '../../../../../../utils/client-address'

const Body = z
  .object({
    label: displayText(USE_CASE_LABEL_MAX, { trim: true }).optional(),
    sort_order: z.coerce.number().int().min(0).max(100000).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), {
    message: 'At least one field must be provided',
  })

function problem(statusCode: number, title: string, detail: string, kind: string) {
  return createError({
    statusCode,
    statusMessage: title,
    data: { type: `https://tokenscope.example.com/errors/${kind}`, title, status: statusCode, detail },
  })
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
  assertSameOrigin(event)

  const activityId = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  const useCaseId = z.string().uuid().safeParse(getRouterParam(event, 'useCaseId'))
  if (!activityId.success || !useCaseId.success) {
    throw problem(400, 'Invalid use case id', 'Expected canonical UUIDs in the URL path.', 'invalid-input')
  }
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const existing = await tx.execute<{ region_id: string | null; label: string }>(sql`
      SELECT region_id::text AS region_id, label
        FROM activity_use_case
       WHERE id = ${useCaseId.data}::uuid AND activity_type_id = ${activityId.data}::uuid
         FOR UPDATE
    `)
    const row = [...existing][0]
    if (!row) throw problem(404, 'Use case not found', 'No use case matches the supplied ids.', 'not-found')

    // why(rbac): the same rule as activity tags, a region admin cannot change a standard use case.
    await requireActivityScope(event, caller, row.region_id)

    const sets: SQL[] = []
    const changed: Record<string, unknown> = {}
    if (body.label !== undefined) {
      sets.push(sql`label = ${body.label}`)
      changed.label = body.label
    }
    if (body.sort_order !== undefined) {
      sets.push(sql`sort_order = ${body.sort_order}`)
      changed.sort_order = body.sort_order
    }
    if (body.is_active !== undefined) {
      sets.push(sql`is_active = ${body.is_active}`)
      changed.is_active = body.is_active
    }

    let updatedRow: UseCaseRow
    try {
      const updated = await tx.execute<UseCaseRow>(sql`
        UPDATE activity_use_case
           SET ${sql.join(sets, sql`, `)}
         WHERE id = ${useCaseId.data}::uuid
        RETURNING id::text AS id, activity_type_id::text AS activity_type_id, region_id::text AS region_id,
                  label, is_standard, sort_order, is_active
      `)
      updatedRow = [...updated][0]!
    } catch (err: unknown) {
      if (pgErrorCode(err) === '23505') {
        throw problem(
          409,
          'Use case already exists',
          `A use case '${body.label ?? row.label}' already exists under this activity in this ${row.region_id === null ? 'global' : 'region'} scope (case-insensitive).`,
          'conflict',
        )
      }
      throw err
    }

    await recordAuditEvent(tx, {
      eventType: 'activity-use-case-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'activity-use-case',
      subjectId: useCaseId.data,
      payload: {
        activity_type_id: activityId.data,
        region_id: row.region_id,
        scope: row.region_id === null ? 'global' : 'region',
        changed,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: updatedRow.id,
      activity_type_id: updatedRow.activity_type_id,
      region_id: updatedRow.region_id,
      label: updatedRow.label,
      is_standard: updatedRow.is_standard,
      sort_order: Number(updatedRow.sort_order),
      is_active: updatedRow.is_active,
      scope: updatedRow.region_id === null ? 'global' : ('region' as 'global' | 'region'),
    }
  })
})
