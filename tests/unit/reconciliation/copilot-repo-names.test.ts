// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { parseRepoRef } from '../../../shared/projects/repo-fingerprint'
import { groupRepoSpend, namedPercent, repoKeyOf } from '../../../server/reconciliation/copilot-repo-names'
import { lastFullUtcMonthStart } from '../../../server/reconciliation/copilot-repo-naming'

describe('repoKeyOf', () => {
  it('keeps a full name, lower-cased', () => {
    expect(repoKeyOf('Acme', 'Acme/Web-App')).toBe('acme/web-app')
  })
  it('joins a bare repository name to its organisation', () => {
    expect(repoKeyOf('Acme', 'Web-App')).toBe('acme/web-app')
    expect(repoKeyOf(' acme ', ' web-app ')).toBe('acme/web-app')
  })
  it('keeps a bare name when no organisation is given', () => {
    expect(repoKeyOf(null, 'web-app')).toBe('web-app')
  })
  it('names no repository for a blank or missing value', () => {
    expect(repoKeyOf('acme', null)).toBeNull()
    expect(repoKeyOf('acme', undefined)).toBeNull()
    expect(repoKeyOf('acme', '   ')).toBeNull()
  })
})

describe('groupRepoSpend', () => {
  it('groups by org, repository and SKU case-insensitively and counts named items', () => {
    const r = groupRepoSpend([
      { organizationName: 'acme', repositoryName: 'acme/web', sku: 'Copilot AI Credits', netAmount: 1.5, grossAmount: 2 },
      { organizationName: 'Acme', repositoryName: 'web', sku: 'copilot ai credits', netAmount: 0.5, grossAmount: 1 },
      { organizationName: 'acme', repositoryName: 'web', sku: 'Copilot Cloud Agent', netAmount: 3, grossAmount: 3 },
      { organizationName: 'acme', repositoryName: null, sku: 'Copilot Enterprise', netAmount: 39, grossAmount: 39 },
    ])
    expect(r.itemsTotal).toBe(4)
    expect(r.itemsNamed).toBe(3)
    expect(r.groups).toHaveLength(2)
    const credits = r.groups.find((g) => g.sku === 'Copilot AI Credits')!
    expect(credits).toMatchObject({ repoKey: 'acme/web', netUsd: 2, grossUsd: 3, itemCount: 2 })
  })
  it('gives each group the fingerprint a binding of that repository has, and none when the report named no owner', () => {
    const r = groupRepoSpend([
      { organizationName: 'acme', repositoryName: 'web', sku: 'a', netAmount: 1 },
      { organizationName: '', repositoryName: 'orphan', sku: 'a', netAmount: 1 },
    ])
    expect(r.groups.find((g) => g.repoKey === 'acme/web')?.repoFingerprint).toBe(parseRepoRef('acme/web')!.fingerprint)
    expect(r.groups.find((g) => g.repoKey === 'orphan')?.repoFingerprint).toBeNull()
  })
  it('reports no groups and a zero count for an empty report', () => {
    expect(groupRepoSpend([])).toEqual({ groups: [], itemsTotal: 0, itemsNamed: 0 })
  })
})

describe('namedPercent', () => {
  it('rounds to a whole percent and is null for zero items', () => {
    expect(namedPercent(3, 1)).toBe(33)
    expect(namedPercent(8, 8)).toBe(100)
    expect(namedPercent(0, 0)).toBeNull()
  })
})

describe('lastFullUtcMonthStart', () => {
  it('is the first of the month before the server day', () => {
    expect(lastFullUtcMonthStart('2026-12-12')).toBe('2026-11-01')
    expect(lastFullUtcMonthStart('2026-01-01')).toBe('2025-12-01')
    expect(lastFullUtcMonthStart('2026-03-31')).toBe('2026-02-01')
  })
})
