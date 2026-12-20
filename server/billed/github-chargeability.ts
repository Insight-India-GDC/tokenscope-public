import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { exposureSourcesOf, type CopilotOrgMode } from '../../shared/usage/provider-capabilities'
import { notChargeableNote } from '../usage/spend/cents'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../governance/verdict'

type Db = PostgresJsDatabase<Record<string, unknown>>

export type GithubChargeability = 'none-connected' | 'chargeable' | 'all-nfr'

interface Unit extends Record<string, unknown> {
  enterprise_id: string | null
  enterprise_slug: string
  org: string | null
}

export function chargeabilityOf(
  units: readonly Unit[],
  ctx: Awaited<ReturnType<typeof loadGovernanceResolutionContext>>,
): GithubChargeability {
  if (units.length === 0) return 'none-connected'
  const exempt = units.map((u) =>
    resolveGithubVerdict(ctx, { providerEnterpriseId: u.enterprise_id, enterpriseSlug: u.enterprise_slug, licenseOrg: u.org }).exempt,
  )
  return exempt.every(Boolean) ? 'all-nfr' : 'chargeable'
}

// why(provider): whether GitHub bills a connection is decided per organisation (the governance verdict: tracked or billed once governance is on, the NFR / demo rule before), so "no bill" means "nothing to bill" only when every connected organisation is NFR.
export async function githubChargeability(db: Db): Promise<GithubChargeability> {
  const [rows, ctx] = await Promise.all([
    db.execute<Unit>(sql`
      SELECT o.provider_enterprise_id::text AS enterprise_id, COALESCE(e.external_id, '') AS enterprise_slug, o.external_org_id AS org
        FROM provider_org o LEFT JOIN provider_enterprise e ON e.id = o.provider_enterprise_id
       WHERE o.provider = 'github'
      UNION ALL
      SELECT e.id::text, e.external_id, NULL
        FROM provider_enterprise e
       WHERE e.provider = 'github'
         AND NOT EXISTS (SELECT 1 FROM provider_org o WHERE o.provider_enterprise_id = e.id)`),
    loadGovernanceResolutionContext(db as never),
  ])
  return chargeabilityOf([...rows], ctx)
}

// why(provider): an NFR-only connection is not chargeable and any chargeable organisation makes the source chargeable, which is the mode the capability table reads.
export const orgModeOf = (state: GithubChargeability): CopilotOrgMode => (state === 'all-nfr' ? 'pool-utilisation' : 'chargeback')

export function githubNotChargeableNote(state: GithubChargeability): string | null {
  return state === 'all-nfr' ? notChargeableNote(exposureSourcesOf('github'), orgModeOf(state)) : null
}

