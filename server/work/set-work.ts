import { createError } from 'h3'
import { desc, and, eq, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sessionTagXactLock } from '../db/advisory-lock'
import { recordAuditEvent } from '../db/audit'
import { workStretch, workItemDelivery } from '../../drizzle/schema'
import { loadSessionActivityVocabulary, matchActivityVocabulary } from '../utils/activity-vocabulary'
import {
  STRETCH_MAX_BACKDATE_MS,
  STRETCH_MAX_PERSON_BACKDATE_MS,
  STRETCH_MAX_SKEW_MS,
  STRETCH_TOO_LATE_CODE,
  WORK_SOURCE_RANK,
  type SetWorkBody,
  type SetWorkResult,
  type WorkSource,
} from '../../shared/work/stretch'
import { workSourceSettings, sourceRefusal } from './settings'
import { loadUseCaseLabels, matchUseCase } from './vocabulary'
import { manualActivityOf, placeStretchOnRows, placedFields } from './place'
import { fillSessionRepo } from './session-repo'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface WorkCaller {
  teammateId: string
  regionId: string
}

export interface WorkContext {
  instanceId?: string
  actorSystem: string
  clientId?: string | null
  now: Date
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function refuse(title: string, detail: string, code?: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: title,
    data: { type: 'https://tokenscope.example.com/errors/validation', title, status: 400, detail, ...(code ? { code } : {}) },
  })
}

export function resolveFrom(requested: string | undefined, now: Date, lastFrom: Date | null, source?: WorkSource): Date {
  // why(invariant): `now` is read before the session lock, so a call that waited on a later one starts where that one started, never before it.
  const notBeforeLast = lastFrom && lastFrom.getTime() > now.getTime() ? lastFrom : now
  if (requested === undefined) return notBeforeLast
  const from = new Date(requested)
  const ahead = from.getTime() - now.getTime()
  if (ahead > STRETCH_MAX_SKEW_MS) refuse('Invalid from', `from is more than ${STRETCH_MAX_SKEW_MS / 60_000} minutes in the future`)
  if (ahead > 0) return notBeforeLast
  // why(invariant): only the person's own explicit word reaches back a week; every other source keeps the 24 hours.
  const person = source === 'person'
  if (-ahead > (person ? STRETCH_MAX_PERSON_BACKDATE_MS : STRETCH_MAX_BACKDATE_MS)) {
    refuse('Invalid from', `from is more than ${person ? '7 days' : '24 hours'} in the past`, STRETCH_TOO_LATE_CODE)
  }
  if (lastFrom && from.getTime() < lastFrom.getTime()) {
    refuse('Invalid from', `from is never before the session's last change (${lastFrom.toISOString()})`)
  }
  return from
}

async function resolveActivity(
  tx: Tx,
  caller: WorkCaller,
  sessionId: string,
  activity: string,
  repo: string | undefined,
): Promise<{ label: string; useCaseActivity: string }> {
  const { vocab, rollUps } = await loadSessionActivityVocabulary(tx, caller.regionId, caller.teammateId, sessionId, repo)
  const match = matchActivityVocabulary(vocab, activity)
  if (match) return { label: match, useCaseActivity: rollUps.get(match.toLowerCase()) ?? match }
  refuse('Unknown activity', `'${activity}' is not an activity for your region. Valid activities: ${[...vocab.values()].join(', ')}.`)
}

async function resolveUseCase(tx: Tx, regionId: string, activity: string, useCase: string | null | undefined): Promise<string | null> {
  if (useCase === null || useCase === undefined) return null
  const labels = await loadUseCaseLabels(tx, regionId, activity)
  const match = matchUseCase(labels, useCase)
  if (match) return match
  refuse(
    'Unknown use case',
    labels.length > 0
      ? `'${useCase}' is not a use case of ${activity}. Valid use cases: ${labels.join(', ')}.`
      : `${activity} has no use cases; leave use_case out.`,
  )
}

async function latestStretch(tx: Tx, teammateId: string, sessionId: string) {
  const [row] = await tx
    .select({
      id: workStretch.id,
      source: workStretch.source,
      tsFrom: workStretch.tsFrom,
      activity: workStretch.activity,
      useCase: workStretch.useCase,
      workItem: workStretch.workItem,
      repoFingerprint: workStretch.repoFingerprint,
    })
    .from(workStretch)
    .where(and(eq(workStretch.claudeSessionId, sessionId), eq(workStretch.teammateId, teammateId)))
    .orderBy(desc(workStretch.tsFrom), desc(workStretch.createdAt))
    .limit(1)
  return row
}

// why(invariant): a detection stretch is idempotent on (person, session, from): the plugin resends unsent stretches with their original time, so a repeat answers with the stretch already stored and changes nothing.
async function existingDetectionStretch(tx: Tx, teammateId: string, sessionId: string, from: Date): Promise<SetWorkResult | null> {
  const [row] = await tx
    .select({
      id: workStretch.id,
      activity: workStretch.activity,
      useCase: workStretch.useCase,
      workItem: workStretch.workItem,
      source: workStretch.source,
      tsFrom: workStretch.tsFrom,
    })
    .from(workStretch)
    .where(
      and(
        eq(workStretch.teammateId, teammateId),
        eq(workStretch.claudeSessionId, sessionId),
        eq(workStretch.source, 'detection'),
        eq(workStretch.tsFrom, from),
      ),
    )
    .limit(1)
  if (!row) return null
  return {
    applied: true,
    repeat: true,
    stretch: {
      id: row.id,
      session_id: sessionId,
      activity: row.activity,
      use_case: row.useCase,
      work_item: row.workItem,
      source: row.source as WorkSource,
      from: row.tsFrom.toISOString(),
    },
    placed_rows: 0,
  }
}


async function markDelivered(tx: Tx, teammateId: string, workItem: string, source: WorkSource): Promise<void> {
  await tx.insert(workItemDelivery).values({ teammateId, workItem, source }).onConflictDoNothing()
}

function auditSubject(sessionId: string): string | null {
  return UUID_RE.test(sessionId) ? sessionId : null
}

async function auditDelivered(tx: Tx, caller: WorkCaller, ctx: WorkContext, body: SetWorkBody): Promise<void> {
  await recordAuditEvent(tx, {
    eventType: 'work-item-delivered',
    actorTeammateId: caller.teammateId,
    actorSystem: ctx.actorSystem,
    subjectKind: 'session',
    subjectId: auditSubject(body.session_id),
    payload: {
      claude_session_id: body.session_id,
      after: { work_item: body.work_item, source: body.source },
      ...(ctx.clientId ? { client_id: ctx.clientId } : {}),
    },
  })
}

export async function setWorkTx(tx: Tx, caller: WorkCaller, body: SetWorkBody, ctx: WorkContext): Promise<SetWorkResult> {
  const settings = await workSourceSettings(tx, caller.teammateId, caller.regionId, ctx.now)
  const refusal = sourceRefusal(settings, body.source)
  if (refusal) return { applied: false, reason: refusal }
  // why(security): a repository fingerprint is stored only while the organisation's detection switch is on, whichever source sends it.
  const repo = settings.detection.org_on ? (body.repo ?? null) : null

  if (body.activity === undefined) {
    await markDelivered(tx, caller.teammateId, body.work_item!, body.source)
    await auditDelivered(tx, caller, ctx, body)
    return { applied: true, delivered: true }
  }

  await tx.execute(sessionTagXactLock(body.session_id, caller.teammateId))
  if (body.source === 'detection' && body.from !== undefined) {
    const repeat = await existingDetectionStretch(tx, caller.teammateId, body.session_id, new Date(body.from))
    if (repeat) return repeat
  }
  const resolved = body.activity === null ? null : await resolveActivity(tx, caller, body.session_id, body.activity, body.repo)
  const activity = resolved?.label ?? null
  const useCase = resolved === null ? null : await resolveUseCase(tx, caller.regionId, resolved.useCaseActivity, body.use_case)
  const last = await latestStretch(tx, caller.teammateId, body.session_id)
  // why(invariant): a detection stretch sent from a clock a little ahead was stored at the server's time, not its own, so its resend finds no row at its own time; the session's latest stretch, from detection, with the same label and repository and stored within the skew allowance before the time sent, is that stretch, and the resend changes nothing. A call that also marks its work item delivered is never answered this way, so the mark is never lost.
  if (body.source === 'detection' && body.from !== undefined && body.delivered !== true && last && last.source === 'detection') {
    const sentAt = new Date(body.from).getTime()
    const storedAt = last.tsFrom.getTime()
    if (
      storedAt < sentAt &&
      sentAt - storedAt <= STRETCH_MAX_SKEW_MS &&
      last.activity === activity &&
      last.useCase === useCase &&
      last.workItem === (body.work_item ?? null) &&
      (last.repoFingerprint ?? null) === repo
    ) {
      return {
        applied: true,
        repeat: true,
        stretch: {
          id: last.id,
          session_id: body.session_id,
          activity: last.activity,
          use_case: last.useCase,
          work_item: last.workItem,
          source: 'detection',
          from: last.tsFrom.toISOString(),
        },
        placed_rows: 0,
      }
    }
  }
  const from = resolveFrom(body.from, ctx.now, last?.tsFrom ?? null, body.source)
  if (last && WORK_SOURCE_RANK[last.source as WorkSource] > WORK_SOURCE_RANK[body.source]) {
    return { applied: false, reason: 'overruled', current_source: last.source as WorkSource }
  }

  const workItem = body.work_item ?? null
  const [stretch] = await tx
    .insert(workStretch)
    .values({
      teammateId: caller.teammateId,
      claudeSessionId: body.session_id,
      activity,
      useCase,
      workItem,
      source: body.source,
      tsFrom: from,
      repoFingerprint: repo,
      // why(invariant): written under the session lock, so the wall clock (not the transaction start) orders stretches with an equal ts_from.
      createdAt: sql`clock_timestamp()`,
    })
    .returning({ id: workStretch.id })
  await fillSessionRepo(tx, caller.teammateId, ctx.instanceId, body.session_id, repo)
  const manual = await manualActivityOf(tx, caller.teammateId, body.session_id)
  const fields = placedFields({ activity, useCase, workItem, source: body.source, fromMs: from.getTime() }, manual)
  const placed = await placeStretchOnRows(tx, caller.teammateId, body.session_id, from, fields)

  const result: SetWorkResult = {
    applied: true,
    stretch: {
      id: stretch!.id,
      session_id: body.session_id,
      activity,
      use_case: useCase,
      work_item: workItem,
      source: body.source,
      from: from.toISOString(),
    },
    placed_rows: placed,
  }
  await recordAuditEvent(tx, {
    eventType: 'work-stretch-set',
    actorTeammateId: caller.teammateId,
    actorSystem: ctx.actorSystem,
    subjectKind: 'session',
    subjectId: auditSubject(body.session_id),
    payload: {
      claude_session_id: body.session_id,
      after: { ...result.stretch, placed_rows: placed },
      ...(ctx.clientId ? { client_id: ctx.clientId } : {}),
    },
  })
  if (body.delivered === true && workItem) {
    await markDelivered(tx, caller.teammateId, workItem, body.source)
    await auditDelivered(tx, caller, ctx, body)
    result.delivered = true
  }
  return result
}
