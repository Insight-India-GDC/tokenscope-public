import { defineEventHandler, createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireActivityScope } from '../../../../../auth/activity-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { pgErrorCode } from '../../../../../db/pg-error'
import { displayText } from '#shared/schemas/display-text'
import { USE_CASE_LABEL_MAX } from '#shared/work/stretch'
import { activityUseCase } from '../../../../../../drizzle/schema'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z.object({
  region_id: z.string().uuid().nullable(),
  label: displayText(USE_CASE_LABEL_MAX, { trim: true }),
  sort_order: z.coerce.number().int().min(0).max(100000).optional(),
})

function problem(statusCode: number, title: string, detail: string, kind: string) {
  return createError({
    statusCode,
    statusMessage: title,
    data: { type: `https://tokenscope.example.com/errors/${kind}`, title, status: statusCode, detail },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const parsedId = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!parsedId.success) {
    throw problem(400, 'Invalid activity tag id', 'Expected a canonical UUID in the URL path.', 'invalid-input')
  }
  const activityId = parsedId.data
  const body = await readValidated(event, Body)

  await requireActivityScope(event, caller, body.region_id)

  const isGlobal = body.region_id === null
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const found = await tx.execute<{ region_id: string | null }>(sql`
      SELECT region_id::text AS region_id FROM activity_type WHERE id = ${activityId}::uuid
    `)
    const activity = [...found][0]
    if (!activity) throw problem(404, 'Activity tag not found', 'No activity tag matches the supplied id.', 'not-found')
    // why(rbac): a use case sits under a standard activity, or under an activity of its own region, so no region reads another's tags.
    if (activity.region_id !== null && activity.region_id !== body.region_id) {
      throw problem(
        400,
        'Use case does not fit this activity',
        'A use case can sit under a standard activity, or under an activity of the same region.',
        'invalid-input',
      )
    }

    let created: { id: string; label: string; sortOrder: number }
    try {
      const [row] = await tx
        .insert(activityUseCase)
        .values({
          activityTypeId: activityId,
          regionId: body.region_id,
          label: body.label,
          isStandard: isGlobal,
          ...(body.sort_order !== undefined ? { sortOrder: body.sort_order } : {}),
        })
        .returning({ id: activityUseCase.id, label: activityUseCase.label, sortOrder: activityUseCase.sortOrder })
      created = row!
    } catch (err: unknown) {
      if (pgErrorCode(err) === '23505') {
        throw problem(
          409,
          'Use case already exists',
          `A use case '${body.label}' already exists under this activity in this ${isGlobal ? 'global' : 'region'} scope (case-insensitive).`,
          'conflict',
        )
      }
      throw err
    }

    await recordAuditEvent(tx, {
      eventType: 'activity-use-case-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'activity-use-case',
      subjectId: created.id,
      payload: {
        activity_type_id: activityId,
        region_id: body.region_id,
        label: body.label,
        is_standard: isGlobal,
        scope: isGlobal ? 'global' : 'region',
        ...(body.sort_order !== undefined ? { sort_order: body.sort_order } : {}),
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created.id,
      activity_type_id: activityId,
      region_id: body.region_id,
      label: created.label,
      is_standard: isGlobal,
      sort_order: Number(created.sortOrder),
      is_active: true,
      scope: isGlobal ? 'global' : ('region' as 'global' | 'region'),
    }
  })
})
