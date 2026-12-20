import { createError, defineEventHandler, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { withMachineRls } from '../../../../db/machine-rls'
import { sessionTagXactLock } from '../../../../db/advisory-lock'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { assertInstanceLive, loadInstance } from '../../../../auth/instance-lifecycle'
import { readValidated } from '../../../../utils/validated-body'
import { SetWorkBody, STRETCH_TOO_LATE_CODE } from '../../../../../shared/work/stretch'
import { setWorkTx } from '../../../../work/set-work'
import { countLateDrop } from '../../../../work/late-drop'

const SidSchema = z.string().uuid()

export const WORK_CALLS_PER_HOUR = 600

function isTooLate(err: unknown): boolean {
  return (err as { data?: { code?: string } } | null)?.data?.code === STRETCH_TOO_LATE_CODE
}

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', undefined, sid)
  const body = await readValidated(event, SetWorkBody)
  const now = new Date()
  let instanceTool = null as string | null

  try {
    return await withMachineRls(teammate, async (tx) => {
      // why(invariant): the session lock comes before the instance row lock, the order the joiner takes them in, so the two cannot deadlock.
      await tx.execute(sessionTagXactLock(body.session_id, teammate.teammateId))
      const row = await loadInstance(tx, sid, { lock: true })
      if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
        throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
      }
      assertInstanceLive(row)
      const [attested] = await tx.execute<{ tool: string }>(sql`SELECT tool FROM instance_attestation WHERE instance_id = ${sid}::uuid`)
      instanceTool = attested?.tool ?? null

      // why(security): counts calls, not rows: every writing call leaves audit rows stamped with its own transaction's now(), so a call that sets work and delivers counts once and a delivery-only call counts too.
      const recent = await tx.execute<{ n: number }>(sql`
        SELECT count(DISTINCT ts_recorded)::int AS n FROM audit_event
         WHERE actor_teammate_id = ${teammate.teammateId}::uuid
           AND ts_recorded > now() - interval '1 hour'
           AND event_type IN ('work-stretch-set', 'work-item-delivered')`)
      if ((recent[0]?.n ?? 0) >= WORK_CALLS_PER_HOUR) {
        throw createError({ statusCode: 429, statusMessage: 'Too many work calls' })
      }

      return setWorkTx(
        tx as never,
        { teammateId: teammate.teammateId, regionId: teammate.regionId },
        body,
        { actorSystem: 'instance-work', clientId: teammate.clientId, now, instanceId: sid },
      )
    })
  } catch (err) {
    // why(invariant): the refusal rolled its transaction back, so the late stretch is counted in a transaction of its own; the caller still gets the same 400.
    if (body.source === 'detection' && instanceTool && isTooLate(err)) {
      await countLateDrop(teammate, instanceTool, now).catch(() => undefined)
    }
    throw err
  }
})
