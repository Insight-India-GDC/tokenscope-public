import { isPreviewOn } from '../../../../../db/preview-features'
import { createError, defineEventHandler, getRouterParam, getHeader } from 'h3'
import { z } from 'zod'
import { isRealUtcDay } from '#shared/schemas/activity'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { getWorkerDb } from '../../../../../db/worker-db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { dispatchWorker } from '../../../../../workers/dispatch'
import { getWorker, UI_TRIGGERABLE_WORKERS } from '../../../../../workers/registry'
import { clientAddress } from '../../../../../utils/client-address'
import { readValidated } from '../../../../../utils/validated-body'

const utcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, 'Use a valid UTC day.')
const dayMs = 86_400_000
const OpenAiWindow = z
  .object({ startDay: utcDay.optional(), endDay: utcDay.optional() })
  .strict()
  .default({})
  .refine(({ startDay, endDay }) => {
    if (!startDay && !endDay) return true
    if (
      !startDay ||
      !endDay ||
      endDay < startDay ||
      endDay >= new Date().toISOString().slice(0, 10)
    )
      return false
    return Date.parse(endDay) - Date.parse(startDay) < 7 * dayMs
  }, 'Select both UTC dates for a range of one to seven closed days.')

export default defineEventHandler(async (event) => {
  // why(rbac): a forced run reconciles all scopes, which exceeds a region admin's scope.
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)

  const name = getRouterParam(event, 'name')
  if (!name) {
    throw createError({ statusCode: 400, statusMessage: 'Missing worker name' })
  }
  if (!UI_TRIGGERABLE_WORKERS.has(name)) {
    throw createError({
      statusCode: 404,
      statusMessage: `Worker '${name}' is not available to run from the UI.`,
    })
  }
  const entry = getWorker(name)
  if (!entry) {
    throw createError({ statusCode: 404, statusMessage: `Unknown worker: ${name}` })
  }
  const window =
    name === 'openai-workspace-sync' ? await readValidated(event, OpenAiWindow) : undefined
  const opts =
    window?.startDay && window.endDay
      ? {
          startingAt: window.startDay,
          endingAt: new Date(Date.parse(window.endDay) + dayMs).toISOString().slice(0, 10),
        }
      : undefined
  if (entry.preview && !(await isPreviewOn(await getWorkerDb(), entry.preview))) {
    throw createError({ statusCode: 404, statusMessage: `Unknown worker: ${name}` })
  }

  const db = await getWorkerDb()
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  await withRequestRls(event, (tx) =>
    recordAuditEvent(tx, {
      eventType: 'admin-run-worker',
      actorTeammateId: caller.teammateId,
      subjectKind: 'worker',
      payload: {
        worker: name,
        trigger: 'ui',
        ...(opts ? { start_day: window?.startDay, end_day: window?.endDay } : {}),
      },
      ipAddress: ip,
      userAgent: ua,
    }),
  )

  return dispatchWorker(db, entry, opts)
})
