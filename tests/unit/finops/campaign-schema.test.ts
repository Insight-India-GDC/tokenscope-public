// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  AnnotationInput,
  CampaignInput,
  CampaignPatch,
  validateCampaignShape,
  type CampaignShape,
} from '../../../shared/schemas/finops-campaign'

const OWNER = '9a1e0000-0000-4000-8000-000000000001'
const REGION = '9a1e0000-0000-4000-8000-000000000002'
const UNIT = '9a1e0000-0000-4000-8000-000000000003'
const PROJECT = '9a1e0000-0000-4000-8000-000000000004'
const CAMPAIGN = '9a1e0000-0000-4000-8000-000000000005'

const valid = {
  name: 'Route routine work to Sonnet',
  ask: 'Use Sonnet for routine edits and keep Opus for design work.',
  ownerTeammateId: OWNER,
  lever: 'R1',
  measure: 'frontier-share',
  target: { value: 0.4, byDay: 60 },
  startDay: '2026-11-10',
  decisionDay: '2027-01-09',
  audience: { kind: 'organisation' },
}

const issuesOf = (r: {
  success: boolean
  error?: { issues: Array<{ path: PropertyKey[]; message: string }> }
}) => (r.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`)

const pathsOf = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) =>
  [...new Set((r.error?.issues ?? []).map((i) => i.path.join('.')))].sort()

describe('CampaignInput', () => {
  it('accepts a whole campaign and trims its text', () => {
    const r = CampaignInput.safeParse({ ...valid, name: '  Route routine work  ' })
    expect(issuesOf(r)).toEqual([])
    expect(r.data?.name).toBe('Route routine work')
  })

  it.each([
    { kind: 'organisation' },
    { kind: 'region', regionId: REGION },
    { kind: 'unit', unitId: UNIT },
    { kind: 'project', projectId: PROJECT },
    { kind: 'group', managerOid: '6f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b' },
  ])('accepts the $kind audience', (audience) => {
    expect(issuesOf(CampaignInput.safeParse({ ...valid, audience }))).toEqual([])
  })

  it('accepts a dollar target above 1 on cost per active day', () => {
    const r = CampaignInput.safeParse({
      ...valid,
      measure: 'cost-per-active-day',
      target: { value: 42.5, byDay: 90 },
      decisionDay: '2027-02-08',
    })
    expect(issuesOf(r)).toEqual([])
  })

  it('accepts a decision day exactly 30 days after the start, across a month end', () => {
    expect(
      issuesOf(
        CampaignInput.safeParse({
          ...valid,
          target: { value: 0.4, byDay: 30 },
          startDay: '2027-01-31',
          decisionDay: '2027-03-02',
        }),
      ),
    ).toEqual([])
  })

  it('refuses a decision day 29 days after the start', () => {
    const r = CampaignInput.safeParse({
      ...valid,
      target: { value: 0.4, byDay: 30 },
      decisionDay: '2026-12-09',
    })
    expect(issuesOf(r)).toEqual([
      'decisionDay: the decision day must be on or after the target checkpoint, day 30 (2026-12-10 or later)',
    ])
  })

  it('refuses a decision on day 60 for a target by day 90', () => {
    const r = CampaignInput.safeParse({
      ...valid,
      target: { value: 0.4, byDay: 90 },
      decisionDay: '2027-01-09',
    })
    expect(issuesOf(r)).toEqual([
      'decisionDay: the decision day must be on or after the target checkpoint, day 90 (2027-02-08 or later)',
    ])
  })

  it('accepts a decision on the target checkpoint itself: day 90 for a target by day 90, day 30 for day 30', () => {
    expect(
      issuesOf(
        CampaignInput.safeParse({
          ...valid,
          target: { value: 0.4, byDay: 90 },
          decisionDay: '2027-02-08',
        }),
      ),
    ).toEqual([])
    expect(
      issuesOf(
        CampaignInput.safeParse({
          ...valid,
          target: { value: 0.4, byDay: 30 },
          decisionDay: '2026-12-10',
        }),
      ),
    ).toEqual([])
  })

  it('refuses a measure that does not belong to the lever', () => {
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, lever: 'R3', measure: 'frontier-share' })),
    ).toEqual(['measure'])
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, lever: 'R4', measure: 'output-share' })),
    ).toEqual(['measure'])
  })

  it('refuses a share target above 1 and a negative target', () => {
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, target: { value: 1.01, byDay: 30 } })),
    ).toEqual(['target.value'])
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, target: { value: -0.1, byDay: 30 } })),
    ).toEqual(['target.value'])
  })

  it('takes a target to 6 decimal places, the stored precision, and refuses a finer one', () => {
    expect(issuesOf(CampaignInput.safeParse({ ...valid, target: { value: 0.123456, byDay: 60 } }))).toEqual([])
    expect(issuesOf(CampaignInput.safeParse({ ...valid, target: { value: 0.1 + 0.2, byDay: 60 } }))).toEqual([
      'target.value: at most 6 decimal places',
    ])
    expect(pathsOf(CampaignPatch.safeParse({ target: { value: 12.1234567, byDay: 60 } }))).toEqual(['target.value'])
  })

  it('refuses a target day that is not a checkpoint', () => {
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, target: { value: 0.4, byDay: 45 } })),
    ).toEqual(['target.byDay'])
  })

  it('refuses a lever that has no dollar figure and an unknown measure', () => {
    expect(pathsOf(CampaignInput.safeParse({ ...valid, lever: 'R6' }))).toEqual(['lever'])
    expect(pathsOf(CampaignInput.safeParse({ ...valid, measure: 'tokens' }))).toEqual(['measure'])
  })

  it.each([
    '2026-02-30',
    '2026-02-29',
    '2026-13-01',
    '2026-11-31',
    '2026-1-10',
    '20261110',
    '2026-11-10T00:00:00Z',
    '',
  ])('refuses %j as a start day without throwing', (startDay) => {
    expect(pathsOf(CampaignInput.safeParse({ ...valid, startDay }))).toEqual(['startDay'])
  })

  it('accepts 29 February in a leap year', () => {
    expect(
      issuesOf(
        CampaignInput.safeParse({
          ...valid,
          target: { value: 0.4, byDay: 30 },
          startDay: '2028-02-29',
          decisionDay: '2028-03-30',
        }),
      ),
    ).toEqual([])
  })

  it('refuses an audience with the wrong id field, a non-uuid id, or an unknown kind', () => {
    expect(
      pathsOf(CampaignInput.safeParse({ ...valid, audience: { kind: 'region', unitId: UNIT } })),
    ).toEqual(['audience.regionId'])
    expect(
      pathsOf(
        CampaignInput.safeParse({ ...valid, audience: { kind: 'unit', unitId: 'engineering' } }),
      ),
    ).toEqual(['audience.unitId'])
    expect(CampaignInput.safeParse({ ...valid, audience: { kind: 'everyone' } }).success).toBe(
      false,
    )
  })

  it('refuses an empty name, an over-long ask and a missing owner', () => {
    expect(pathsOf(CampaignInput.safeParse({ ...valid, name: '   ' }))).toEqual(['name'])
    expect(pathsOf(CampaignInput.safeParse({ ...valid, ask: 'a'.repeat(281) }))).toEqual(['ask'])
    const noOwner = Object.fromEntries(
      Object.entries(valid).filter(([k]) => k !== 'ownerTeammateId'),
    )
    expect(pathsOf(CampaignInput.safeParse(noOwner))).toEqual(['ownerTeammateId'])
  })

  it('counts length in characters as the database does, so 120 emoji fit a name', () => {
    expect(issuesOf(CampaignInput.safeParse({ ...valid, name: '🚀'.repeat(120) }))).toEqual([])
    expect(pathsOf(CampaignInput.safeParse({ ...valid, name: '🚀'.repeat(121) }))).toEqual(['name'])
  })

  it('refuses control characters in the name and ask, and keeps markup as plain text', () => {
    expect(pathsOf(CampaignInput.safeParse({ ...valid, name: 'Route\u001b[31m work' }))).toEqual([
      'name',
    ])
    expect(pathsOf(CampaignInput.safeParse({ ...valid, ask: 'line\u0000break' }))).toEqual(['ask'])
    const hostile = `<img src=x onerror=alert(1)>'; DROP TABLE finops_campaign; --`
    const r = CampaignInput.safeParse({ ...valid, name: hostile })
    expect(r.data?.name).toBe(hostile)
  })

  it('refuses a manager id with spaces or markup', () => {
    expect(
      pathsOf(
        CampaignInput.safeParse({ ...valid, audience: { kind: 'group', managerOid: 'a b' } }),
      ),
    ).toEqual(['audience.managerOid'])
    expect(
      pathsOf(
        CampaignInput.safeParse({ ...valid, audience: { kind: 'group', managerOid: '<x>' } }),
      ),
    ).toEqual(['audience.managerOid'])
  })

  it('drops fields it does not know, so archive state cannot be set through it', () => {
    const r = CampaignInput.safeParse({
      ...valid,
      archivedAt: '2026-12-01T00:00:00Z',
      id: CAMPAIGN,
    })
    expect(r.success).toBe(true)
    expect(r.data).not.toHaveProperty('archivedAt')
    expect(r.data).not.toHaveProperty('id')
  })
})

describe('CampaignPatch', () => {
  it('accepts a single field', () => {
    expect(issuesOf(CampaignPatch.safeParse({ name: 'New name' }))).toEqual([])
  })

  it('refuses an empty patch and one with only unknown fields', () => {
    expect(CampaignPatch.safeParse({}).success).toBe(false)
    expect(CampaignPatch.safeParse({ archivedBy: OWNER }).success).toBe(false)
  })

  it('leaves every cross-field rule to the merged campaign, so a patch is refused only when malformed', () => {
    for (const patch of [
      { lever: 'R3', measure: 'frontier-share' },
      { startDay: '2026-11-10', decisionDay: '2026-11-20' },
      { startDay: '2026-11-10', decisionDay: '2026-12-10', target: { value: 0.4, byDay: 90 } },
      { measure: 'cache-reuse', target: { value: 3, byDay: 30 } },
    ])
      expect(issuesOf(CampaignPatch.safeParse(patch))).toEqual([])
    expect(
      validateCampaignShape({
        lever: 'R1',
        measure: 'cache-reuse',
        target: { value: 3, byDay: 30 },
        startDay: '2026-11-10',
        decisionDay: '2026-11-20',
      }).map((i) => i.path.join('.')),
    ).toEqual(['measure', 'decisionDay', 'target.value'])
  })

  it('cannot see a rule broken only against the stored row: validateCampaignShape on the merged row catches it', () => {
    const stored: CampaignShape = {
      lever: 'R1',
      measure: 'frontier-share',
      target: { value: 0.4, byDay: 60 },
      startDay: '2026-11-10',
      decisionDay: '2027-01-09',
    }
    const patch = CampaignPatch.parse({ decisionDay: '2026-12-20' })
    expect(
      validateCampaignShape({ ...stored, decisionDay: patch.decisionDay ?? stored.decisionDay }),
    ).toEqual([
      {
        path: ['decisionDay'],
        message:
          'the decision day must be on or after the target checkpoint, day 60 (2027-01-09 or later)',
      },
    ])
    const later = CampaignPatch.parse({ target: { value: 0.3, byDay: 90 } })
    expect(validateCampaignShape({ ...stored, target: later.target ?? stored.target })).toEqual([
      {
        path: ['decisionDay'],
        message:
          'the decision day must be on or after the target checkpoint, day 90 (2027-02-08 or later)',
      },
    ])
    expect(validateCampaignShape({ ...stored, lever: 'R3' })).toEqual([
      { path: ['measure'], message: 'lever R3 is measured by cache-reuse or cost-per-active-day' },
    ])
    expect(validateCampaignShape(stored)).toEqual([])
  })

  it('refuses a near-miss date in a patch without throwing', () => {
    expect(
      pathsOf(CampaignPatch.safeParse({ startDay: '2026-02-30', decisionDay: '2026-04-01' })),
    ).toEqual(['startDay'])
  })
})

describe('AnnotationInput', () => {
  it('accepts a note on one campaign and a note on every campaign', () => {
    expect(
      issuesOf(
        AnnotationInput.safeParse({
          day: '2026-12-01',
          title: 'Opus price cut',
          note: 'List price fell',
          campaignId: CAMPAIGN,
        }),
      ),
    ).toEqual([])
    const all = AnnotationInput.safeParse({ day: '2026-12-25', title: 'Holiday', campaignId: null })
    expect(issuesOf(all)).toEqual([])
    expect(all.data?.note).toBeUndefined()
  })

  it('reads a blank note as no note', () => {
    expect(
      AnnotationInput.parse({ day: '2026-12-01', title: 'Release', note: '   ', campaignId: null })
        .note,
    ).toBeNull()
  })

  it('refuses a near-miss day, an over-long title or note, a control character and a missing campaignId', () => {
    expect(
      pathsOf(AnnotationInput.safeParse({ day: '2026-02-30', title: 'x', campaignId: null })),
    ).toEqual(['day'])
    expect(
      pathsOf(
        AnnotationInput.safeParse({ day: '2026-12-01', title: 'x'.repeat(81), campaignId: null }),
      ),
    ).toEqual(['title'])
    expect(
      pathsOf(
        AnnotationInput.safeParse({
          day: '2026-12-01',
          title: 'x',
          note: 'y'.repeat(281),
          campaignId: null,
        }),
      ),
    ).toEqual(['note'])
    expect(
      pathsOf(
        AnnotationInput.safeParse({ day: '2026-12-01', title: 'a\u0007b', campaignId: null }),
      ),
    ).toEqual(['title'])
    expect(pathsOf(AnnotationInput.safeParse({ day: '2026-12-01', title: 'x' }))).toEqual([
      'campaignId',
    ])
    expect(
      pathsOf(AnnotationInput.safeParse({ day: '2026-12-01', title: 'x', campaignId: 'all' })),
    ).toEqual(['campaignId'])
  })
})
