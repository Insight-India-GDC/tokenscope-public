import { githubRepoFingerprint } from '../../shared/projects/repo-fingerprint'

export interface RepoBillingItem {
  organizationName?: string | null
  repositoryName?: string | null
  sku?: string | null
  netAmount?: number
  grossAmount?: number
}

export interface RepoSpendGroup {
  organizationName: string
  repositoryName: string
  repoKey: string
  repoFingerprint: string | null
  sku: string
  netUsd: number
  grossUsd: number
  itemCount: number
}

export interface RepoNaming {
  groups: RepoSpendGroup[]
  itemsTotal: number
  itemsNamed: number
}

// why(provider): GitHub's report gives "org/repo" or only "repo" beside organizationName; both reduce to the lower-cased "org/repo", hashed into the fingerprint a project binding is matched on.
export function repoKeyOf(organizationName: string | null | undefined, repositoryName: string | null | undefined): string | null {
  const repo = (repositoryName ?? '').trim().toLowerCase()
  if (!repo) return null
  if (repo.includes('/')) return repo
  const org = (organizationName ?? '').trim().toLowerCase()
  return org ? `${org}/${repo}` : repo
}

function money(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export function groupRepoSpend(items: readonly RepoBillingItem[]): RepoNaming {
  const byKey = new Map<string, RepoSpendGroup>()
  let itemsNamed = 0
  for (const it of items) {
    const repoKey = repoKeyOf(it.organizationName, it.repositoryName)
    if (!repoKey) continue
    itemsNamed += 1
    const organizationName = (it.organizationName ?? '').trim()
    const sku = (it.sku ?? '').trim()
    const k = [organizationName.toLowerCase(), repoKey, sku.toLowerCase()].join('|')
    const g = byKey.get(k) ?? {
      organizationName,
      repositoryName: (it.repositoryName ?? '').trim(),
      repoKey,
      repoFingerprint: githubRepoFingerprint(repoKey),
      sku,
      netUsd: 0,
      grossUsd: 0,
      itemCount: 0,
    }
    g.netUsd += money(it.netAmount)
    g.grossUsd += money(it.grossAmount)
    g.itemCount += 1
    byKey.set(k, g)
  }
  return { groups: [...byKey.values()], itemsTotal: items.length, itemsNamed }
}

export function namedPercent(itemsTotal: number, itemsNamed: number): number | null {
  if (!(itemsTotal > 0)) return null
  return Math.round((itemsNamed / itemsTotal) * 100)
}
