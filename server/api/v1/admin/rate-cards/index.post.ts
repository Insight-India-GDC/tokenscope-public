import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { RateCardBody, assertNoDuplicateLines } from '../../../../admin/rate-card-draft'
import { lockBusinessUnit, resolveRateCardTarget } from '../../../../admin/rate-card-target'
import { rateCard, rateLine } from '../../../../../drizzle/schema'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, RateCardBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  assertNoDuplicateLines(body.lines)
  const { regionId, couId } = await resolveRateCardTarget(event, caller.role, body)

  return await withRequestRls(event, async (tx) => {
    if (couId && regionId) await lockBusinessUnit(tx, couId, regionId)
    if (regionId && !couId) {
      const regionRows = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM region WHERE id = ${regionId}::uuid LIMIT 1
      `)
      if (![...regionRows][0]) {
        throw createError({
          statusCode: 404,
          statusMessage: 'Region not found',
          data: {
            type: 'https://tokenscope.example.com/errors/not-found',
            title: 'Region not found',
            status: 404,
            detail: 'No region matches the supplied id.',
          },
        })
      }
    }

    const versionRows = await tx.execute<{ next_version: number }>(sql`
      SELECT COALESCE(MAX(version), 0) + 1 AS next_version
        FROM rate_card
       WHERE scope_key = ${body.scope_key}
         AND region_id IS NOT DISTINCT FROM ${regionId}::uuid
         AND cou_id IS NOT DISTINCT FROM ${couId}::uuid
    `)
    const version = [...versionRows][0]!.next_version

    let created: { id: string } | undefined
    try {
      ;[created] = await tx
        .insert(rateCard)
        .values({
          scopeKey: body.scope_key,
          effective: body.effective,
          basis: body.basis,
          provenance: body.provenance,
          version,
          regionId,
          couId,
          createdBy: caller.teammateId,
        })
        .returning({ id: rateCard.id })
      await tx.insert(rateLine).values(
        body.lines.map((line) => ({
          rateCardId: created!.id,
          unit: line.unit,
          unitQty: String(line.unit_qty),
          unitCostUsd: line.unit_cost_usd,
          model: line.model,
        })),
      )
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23P01': {
          title: 'Rate-card period overlaps',
          detail: 'A card already covers this period for this scope.',
        },
        '23505': {
          title: 'Duplicate rate line',
          detail: 'Two lines share the same (unit, model) pair.',
        },
        '23503': {
          status: 404,
          title: couId ? 'Business Unit not found' : 'Region not found',
          detail: couId
            ? 'The Business Unit was deleted while creating the rate card.'
            : 'The region was deleted while creating the rate card.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'rate-card-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'rate-card',
      subjectId: created!.id,
      payload: {
        scope_key: body.scope_key,
        region_id: regionId,
        cou_id: couId,
        effective: body.effective,
        basis: body.basis,
        provenance: body.provenance,
        version,
        lines: body.lines,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created!.id,
      scope_key: body.scope_key,
      region_id: regionId,
      cou_id: couId,
      version,
      line_count: body.lines.length,
    }
  })
})
