import { asc, desc, eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { finopsCampaign } from '../../drizzle/schema/finops-campaign'
import { DOLLAR_LEVERS, type DollarLever } from '../../shared/finops/levers'
import {
  AUDIENCE_KINDS,
  CAMPAIGN_CHECKPOINTS,
  CAMPAIGN_MEASURES,
  type AudienceKind,
  type CampaignAudience,
  type CampaignMeasure,
  type CheckpointDay,
} from '../../shared/finops/campaigns'

type Db = PostgresJsDatabase<typeof schema>

export interface CampaignRow {
  id: string
  name: string
  ask: string
  ownerTeammateId: string
  lever: DollarLever
  measure: CampaignMeasure
  targetValue: number
  targetDay: CheckpointDay
  startDay: string
  decisionDay: string
  audience: CampaignAudience
  archivedAt: string | null
  archivedBy: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface AudienceColumns {
  audienceKind: AudienceKind
  audienceRegionId: string | null
  audienceUnitId: string | null
  audienceProjectId: string | null
  audienceGroupOid: string | null
}

type StoredCampaign = typeof finopsCampaign.$inferSelect

export function audienceColumns(audience: CampaignAudience): AudienceColumns {
  const none: AudienceColumns = {
    audienceKind: audience.kind,
    audienceRegionId: null,
    audienceUnitId: null,
    audienceProjectId: null,
    audienceGroupOid: null,
  }
  switch (audience.kind) {
    case 'organisation':
      return none
    case 'region':
      return { ...none, audienceRegionId: audience.regionId }
    case 'unit':
      return { ...none, audienceUnitId: audience.unitId }
    case 'project':
      return { ...none, audienceProjectId: audience.projectId }
    case 'group':
      return { ...none, audienceGroupOid: audience.managerOid }
  }
}

function malformed(id: string, what: string): never {
  throw new Error(`finops_campaign ${id}: ${what}`)
}

function isAudienceKind(v: string): v is AudienceKind {
  return (AUDIENCE_KINDS as readonly string[]).includes(v)
}

function isDollarLever(v: string): v is DollarLever {
  return (DOLLAR_LEVERS as readonly string[]).includes(v)
}

function isCampaignMeasure(v: string): v is CampaignMeasure {
  return (CAMPAIGN_MEASURES as readonly string[]).includes(v)
}

function isCheckpointDay(v: number): v is CheckpointDay {
  return (CAMPAIGN_CHECKPOINTS as readonly number[]).includes(v)
}

export function audienceFromColumns(
  id: string,
  c: { [K in keyof AudienceColumns]: string | null },
): CampaignAudience {
  const kind = c.audienceKind
  if (kind === null || !isAudienceKind(kind))
    return malformed(id, `unknown audience kind ${String(kind)}`)
  const set = [
    c.audienceRegionId,
    c.audienceUnitId,
    c.audienceProjectId,
    c.audienceGroupOid,
  ].filter((v) => v !== null)
  if (set.length !== (kind === 'organisation' ? 0 : 1))
    return malformed(id, `audience ${kind} has ${set.length} columns set`)
  switch (kind) {
    case 'organisation':
      return { kind }
    case 'region':
      return c.audienceRegionId !== null
        ? { kind, regionId: c.audienceRegionId }
        : malformed(id, 'region audience without a region')
    case 'unit':
      return c.audienceUnitId !== null
        ? { kind, unitId: c.audienceUnitId }
        : malformed(id, 'unit audience without a unit')
    case 'project':
      return c.audienceProjectId !== null
        ? { kind, projectId: c.audienceProjectId }
        : malformed(id, 'project audience without a project')
    case 'group':
      return c.audienceGroupOid !== null
        ? { kind, managerOid: c.audienceGroupOid }
        : malformed(id, 'group audience without a manager')
  }
}

export function toCampaignRow(r: StoredCampaign): CampaignRow {
  const targetDay = r.targetDay
  if (!isDollarLever(r.lever)) return malformed(r.id, `unknown lever ${r.lever}`)
  if (!isCampaignMeasure(r.measure)) return malformed(r.id, `unknown measure ${r.measure}`)
  if (!isCheckpointDay(targetDay))
    return malformed(r.id, `target day ${targetDay} is not a checkpoint`)
  return {
    id: r.id,
    name: r.name,
    ask: r.ask,
    ownerTeammateId: r.ownerTeammateId,
    lever: r.lever,
    measure: r.measure,
    targetValue: Number(r.targetValue),
    targetDay,
    startDay: r.startDay,
    decisionDay: r.decisionDay,
    audience: audienceFromColumns(r.id, r),
    archivedAt: r.archivedAt?.toISOString() ?? null,
    archivedBy: r.archivedBy,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }
}

export async function readCampaign(db: Db, id: string): Promise<CampaignRow | null> {
  const [row] = await db.select().from(finopsCampaign).where(eq(finopsCampaign.id, id)).limit(1)
  return row ? toCampaignRow(row) : null
}

export async function lockCampaignRow(db: Db, id: string): Promise<CampaignRow | null> {
  const [row] = await db.select().from(finopsCampaign).where(eq(finopsCampaign.id, id)).limit(1).for('update')
  return row ? toCampaignRow(row) : null
}

export function sameResultInputs(a: CampaignRow, b: CampaignRow): boolean {
  const inputs = (r: CampaignRow) =>
    JSON.stringify([r.lever, r.measure, r.targetValue, r.targetDay, r.startDay, r.decisionDay, audienceColumns(r.audience)])
  return inputs(a) === inputs(b)
}

export async function listCampaignRows(db: Db): Promise<CampaignRow[]> {
  const rows = await db
    .select()
    .from(finopsCampaign)
    .orderBy(desc(finopsCampaign.startDay), asc(finopsCampaign.name), asc(finopsCampaign.id))
  return rows.map(toCampaignRow)
}
