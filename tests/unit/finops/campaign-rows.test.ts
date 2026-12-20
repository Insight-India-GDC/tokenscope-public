// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  audienceColumns,
  audienceFromColumns,
  toCampaignRow,
} from '../../../server/finops/campaign-rows'
import type { CampaignAudience } from '../../../shared/finops/campaigns'

const ID = '9a1e0000-0000-4000-8000-000000000010'
const PERSON = '9a1e0000-0000-4000-8000-000000000011'
const REGION = '9a1e0000-0000-4000-8000-000000000012'

const AUDIENCES: CampaignAudience[] = [
  { kind: 'organisation' },
  { kind: 'region', regionId: REGION },
  { kind: 'unit', unitId: '9a1e0000-0000-4000-8000-000000000013' },
  { kind: 'project', projectId: '9a1e0000-0000-4000-8000-000000000014' },
  { kind: 'group', managerOid: '6f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b' },
]

const stored = {
  id: ID,
  name: 'Route routine work',
  ask: 'Use Sonnet for routine edits.',
  ownerTeammateId: PERSON,
  lever: 'R1',
  measure: 'frontier-share',
  targetValue: '0.400000',
  targetDay: 60,
  startDay: '2026-11-10',
  decisionDay: '2026-12-10',
  ...audienceColumns({ kind: 'region', regionId: REGION }),
  archivedAt: null,
  archivedBy: null,
  createdBy: PERSON,
  createdAt: new Date('2026-11-01T09:30:00.000Z'),
  updatedAt: new Date('2026-11-02T10:00:00.000Z'),
}

describe('campaign audience columns', () => {
  it.each(AUDIENCES)(
    'round-trips the $kind audience through exactly one column (none for the organisation)',
    (a) => {
      const cols = audienceColumns(a)
      const set = [
        cols.audienceRegionId,
        cols.audienceUnitId,
        cols.audienceProjectId,
        cols.audienceGroupOid,
      ].filter((v) => v !== null)
      expect(cols.audienceKind).toBe(a.kind)
      expect(set).toHaveLength(a.kind === 'organisation' ? 0 : 1)
      expect(audienceFromColumns(ID, cols)).toEqual(a)
    },
  )

  it('refuses a stored row whose kind and column disagree, or that sets two columns', () => {
    const region = audienceColumns({ kind: 'region', regionId: REGION })
    expect(() => audienceFromColumns(ID, { ...region, audienceKind: 'unit' })).toThrow(
      /without a unit/,
    )
    expect(() => audienceFromColumns(ID, { ...region, audienceGroupOid: 'm1' })).toThrow(
      /2 columns/,
    )
    expect(() => audienceFromColumns(ID, { ...region, audienceKind: 'everyone' })).toThrow(
      /unknown audience kind/,
    )
  })
})

describe('toCampaignRow', () => {
  it('maps a stored row to the campaign row: numeric target as a number, instants as ISO strings', () => {
    expect(toCampaignRow(stored)).toEqual({
      id: ID,
      name: 'Route routine work',
      ask: 'Use Sonnet for routine edits.',
      ownerTeammateId: PERSON,
      lever: 'R1',
      measure: 'frontier-share',
      targetValue: 0.4,
      targetDay: 60,
      startDay: '2026-11-10',
      decisionDay: '2026-12-10',
      audience: { kind: 'region', regionId: REGION },
      archivedAt: null,
      archivedBy: null,
      createdBy: PERSON,
      createdAt: '2026-11-01T09:30:00.000Z',
      updatedAt: '2026-11-02T10:00:00.000Z',
    })
  })

  it('carries the archive pair', () => {
    const row = toCampaignRow({
      ...stored,
      archivedAt: new Date('2026-12-01T00:00:00.000Z'),
      archivedBy: PERSON,
    })
    expect(row).toMatchObject({ archivedAt: '2026-12-01T00:00:00.000Z', archivedBy: PERSON })
  })

  it('refuses a lever, measure or target day outside the contract', () => {
    expect(() => toCampaignRow({ ...stored, lever: 'R6' })).toThrow(/unknown lever/)
    expect(() => toCampaignRow({ ...stored, measure: 'tokens' })).toThrow(/unknown measure/)
    expect(() => toCampaignRow({ ...stored, targetDay: 45 })).toThrow(/not a checkpoint/)
  })
})
