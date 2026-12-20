import { createError, defineEventHandler, getRouterParam, readValidatedBody, setResponseStatus } from 'h3'
import { and, eq, gt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { assertInstanceLive, loadInstance } from '../../../../auth/instance-lifecycle'
import { autoClassificationOn } from '../../../../usage/auto-placement'
import { requestClock } from '../../../../utils/request-clock'

const SidSchema = z.string().uuid()

const Body = z.object({
  claudeSessionId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  repoFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  launchCodeHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
})

export const REPORTS_PER_HOUR = 60

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', getDb() as never, sid)

  const body = await readValidatedBody(event, (d) => Body.safeParse(d))
  if (!body.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid claudeSessionId' })
  }
  const claudeSessionId = body.data.claudeSessionId
  await withMachineRls(teammate, async (tx) => {
    const row = await loadInstance(tx, sid, { lock: true })
    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }
    assertInstanceLive(row)
    // why(security): the placement hashes are stored only while the organisation switch is on for this person's region, so a stale plugin cache stores nothing while it is off.
    const placing = await autoClassificationOn(tx as never, teammate.regionId, Math.floor(Date.parse(requestClock(event).now) / 1000))
    const repoFingerprint = placing ? (body.data.repoFingerprint ?? null) : null
    const launchCodeHash = placing ? (body.data.launchCodeHash ?? null) : null

    const [existing] = await tx
      .select({ one: sql<number>`1` })
      .from(schema.sessionInstanceReport)
      .where(
        and(
          eq(schema.sessionInstanceReport.instanceId, sid),
          eq(schema.sessionInstanceReport.claudeSessionId, claudeSessionId),
        ),
      )
      .limit(1)
    if (existing) {
      // why(invariant): a re-report only fills a field that was empty and never replaces one, so a later report from another checkout cannot move work already placed by the first.
      if (repoFingerprint || launchCodeHash) {
        await tx
          .update(schema.sessionInstanceReport)
          .set({
            repoFingerprint: sql`COALESCE(${schema.sessionInstanceReport.repoFingerprint}, ${repoFingerprint})`,
            launchCodeHash: sql`COALESCE(${schema.sessionInstanceReport.launchCodeHash}, ${launchCodeHash})`,
          })
          .where(
            and(
              eq(schema.sessionInstanceReport.instanceId, sid),
              eq(schema.sessionInstanceReport.claudeSessionId, claudeSessionId),
            ),
          )
      }
      return
    }

    const [recent] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.sessionInstanceReport)
      .where(
        and(
          eq(schema.sessionInstanceReport.instanceId, sid),
          gt(schema.sessionInstanceReport.reportedAt, sql`now() - interval '1 hour'`),
        ),
      )
    if ((recent?.n ?? 0) >= REPORTS_PER_HOUR) {
      throw createError({ statusCode: 429, statusMessage: 'Too many session reports' })
    }

    await tx
      .insert(schema.sessionInstanceReport)
      .values({ claudeSessionId, instanceId: sid, repoFingerprint, launchCodeHash })
      .onConflictDoNothing()
  })

  setResponseStatus(event, 204)
  return null
})
