import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type { CoverageState } from './coverage'
import type { CensusUnavailableReason, EnterpriseCoverageResult } from './github-coverage'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const DEFAULT_COVERAGE_OBSERVATION_TTL_MS = 3 * 60 * 60 * 1000

export interface PersistedEnterpriseCensus {
  available: boolean
  capped: boolean
  reason: CensusUnavailableReason | null
  orgCount: number | null
  observedAt: string | null
  stale: boolean
}

export interface PersistedOrgObservation {
  org: string
  state: CoverageState
  lastObservedState: CoverageState
  providerOrgId: string | null
  observedAt: string
  stale: boolean
}

export interface PersistedEnterpriseCoverage {
  enterpriseId: string
  census: PersistedEnterpriseCensus
  orgs: PersistedOrgObservation[]
}

export async function persistEnterpriseCoverage(
  db: Db,
  result: EnterpriseCoverageResult,
  opts: { now?: Date; ttlMs?: number } = {},
): Promise<void> {
  const now = opts.now ?? new Date()
  const ttlMs = opts.ttlMs ?? DEFAULT_COVERAGE_OBSERVATION_TTL_MS
  const observedAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString()

  await db.execute(sql`
    INSERT INTO provider_enterprise_coverage_census
      (provider_enterprise_id, available, capped, unavailable_reason, org_count, observed_at, expires_at)
    VALUES (
      ${result.enterpriseId}::uuid, ${result.census.available}, ${result.census.capped},
      ${result.census.reason}, ${result.census.orgCount}, ${observedAt}::timestamptz, ${expiresAt}::timestamptz
    )
    ON CONFLICT (provider_enterprise_id) DO UPDATE SET
      available = EXCLUDED.available,
      capped = EXCLUDED.capped,
      unavailable_reason = EXCLUDED.unavailable_reason,
      org_count = EXCLUDED.org_count,
      observed_at = EXCLUDED.observed_at,
      expires_at = EXCLUDED.expires_at
  `)

  for (const org of result.orgs) {
    await db.execute(sql`
      INSERT INTO provider_org_coverage
        (provider_enterprise_id, org_login, state, provider_org_id, observed_at, expires_at)
      VALUES (
        ${result.enterpriseId}::uuid, ${org.org}, ${org.state}, ${org.providerOrgId}::uuid,
        ${observedAt}::timestamptz, ${expiresAt}::timestamptz
      )
      ON CONFLICT (provider_enterprise_id, org_login) DO UPDATE SET
        state = EXCLUDED.state,
        provider_org_id = EXCLUDED.provider_org_id,
        observed_at = EXCLUDED.observed_at,
        expires_at = EXCLUDED.expires_at
    `)
  }
}

interface CensusRow extends Record<string, unknown> {
  provider_enterprise_id: string
  available: boolean
  capped: boolean
  unavailable_reason: string | null
  org_count: number | null
  observed_at: string
  expires_at: string
}

interface OrgRow extends Record<string, unknown> {
  provider_enterprise_id: string
  org_login: string
  state: string
  provider_org_id: string | null
  observed_at: string
  expires_at: string
}

function censusFromRow(row: CensusRow | undefined, now: Date): PersistedEnterpriseCensus {
  if (!row) {
    return { available: false, capped: false, reason: null, orgCount: null, observedAt: null, stale: false }
  }
  const stale = new Date(row.expires_at).getTime() < now.getTime()
  return {
    available: stale ? false : row.available,
    capped: row.capped,
    reason: (row.unavailable_reason as CensusUnavailableReason | null) ?? null,
    orgCount: stale ? null : row.org_count,
    observedAt: row.observed_at,
    stale,
  }
}

function orgFromRow(row: OrgRow, now: Date): PersistedOrgObservation {
  const stale = new Date(row.expires_at).getTime() < now.getTime()
  const lastObservedState = row.state as CoverageState
  return {
    org: row.org_login,
    state: stale ? 'coverage-unknown' : lastObservedState,
    lastObservedState,
    providerOrgId: row.provider_org_id,
    observedAt: row.observed_at,
    stale,
  }
}

export async function loadPersistedEnterpriseCoverage(
  db: Db,
  enterpriseId: string,
  opts: { now?: Date } = {},
): Promise<PersistedEnterpriseCoverage> {
  const now = opts.now ?? new Date()
  const censusRows = await db.execute<CensusRow>(sql`
    SELECT provider_enterprise_id::text AS provider_enterprise_id, available, capped, unavailable_reason,
           org_count, observed_at::text AS observed_at, expires_at::text AS expires_at
    FROM provider_enterprise_coverage_census WHERE provider_enterprise_id = ${enterpriseId}::uuid
  `)
  const orgRows = await db.execute<OrgRow>(sql`
    SELECT provider_enterprise_id::text AS provider_enterprise_id, org_login, state,
           provider_org_id::text AS provider_org_id, observed_at::text AS observed_at, expires_at::text AS expires_at
    FROM provider_org_coverage WHERE provider_enterprise_id = ${enterpriseId}::uuid ORDER BY org_login
  `)
  return {
    enterpriseId,
    census: censusFromRow([...censusRows][0], now),
    orgs: [...orgRows].map((r) => orgFromRow(r, now)),
  }
}

// why(perf): one read, not two more per enterprise in turn; every page with the coverage line waits on its slowest phase, and each extra wave queues behind the page's heaviest reads.
export async function loadAllPersistedCoverage(
  db: Db,
  opts: { now?: Date } = {},
): Promise<PersistedEnterpriseCoverage[]> {
  const now = opts.now ?? new Date()
  const rows = await db.execute<{ id: string; census: CensusRow | null; orgs: OrgRow[] | null }>(sql`
    SELECT e.id::text AS id,
      (SELECT to_jsonb(c) FROM (
         SELECT provider_enterprise_id::text AS provider_enterprise_id, available, capped, unavailable_reason,
                org_count, observed_at::text AS observed_at, expires_at::text AS expires_at
         FROM provider_enterprise_coverage_census WHERE provider_enterprise_id = e.id LIMIT 1) c) AS census,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.org_login) FROM (
         SELECT provider_enterprise_id::text AS provider_enterprise_id, org_login, state,
                provider_org_id::text AS provider_org_id, observed_at::text AS observed_at, expires_at::text AS expires_at
         FROM provider_org_coverage WHERE provider_enterprise_id = e.id) o) AS orgs
    FROM provider_enterprise e
    WHERE e.provider = 'github'
    ORDER BY e.display_name, e.id
  `)
  return [...rows].map((r) => ({
    enterpriseId: r.id,
    census: censusFromRow(r.census ?? undefined, now),
    orgs: (r.orgs ?? []).map((o) => orgFromRow(o, now)),
  }))
}
