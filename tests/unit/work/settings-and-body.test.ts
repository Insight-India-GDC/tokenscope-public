// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { detectionOrgOn, detectionSwitchFor, onFromIso, sourceRefusal } from '../../../server/work/settings'
import { SetWorkBody, type WorkSourceSettings } from '../../../shared/work/stretch'
import { formatGovernanceValue } from '../../../shared/governance/settings-meta'

const SESSION = '9a1e0000-0000-4000-8000-0000000c5e55'
const FINGERPRINT = 'a'.repeat(64)

describe('the organisation switch holds in every region', () => {
  const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
  const exec = (platform: number, region: number | null, onFrom = 0) =>
    ({
      execute: async () => [
        { key: 'work.detection_source', scope_type: 'platform', value: String(platform) },
        ...(region === null ? [] : [{ key: 'work.detection_source', scope_type: 'region', value: String(region) }]),
        { key: 'work.detection_on_from', scope_type: 'platform', value: String(onFrom) },
      ],
    }) as never

  it('a region can turn it off for itself', async () => {
    expect(await detectionSwitchFor(exec(1, 0), REGION)).toEqual({ switchValue: 0, onFromSeconds: 0 })
  })

  it('a region can never turn it on while the platform switch is off', async () => {
    expect(await detectionSwitchFor(exec(0, 1), REGION)).toEqual({ switchValue: 0, onFromSeconds: 0 })
  })

  it('with no region value the platform decides, and the date is the platform one', async () => {
    expect(await detectionSwitchFor(exec(1, null, 1_800_000_000), REGION)).toEqual({ switchValue: 1, onFromSeconds: 1_800_000_000 })
  })
})

describe('the organisation switch is on from its date', () => {
  const from = Date.UTC(2026, 11, 19) / 1000
  it('is off while the switch is off, whatever the date', () => {
    expect(detectionOrgOn(0, 0, new Date())).toBe(false)
    expect(detectionOrgOn(0, from, new Date((from + 10) * 1000))).toBe(false)
  })
  it('is on at once with no date, and from the date otherwise', () => {
    expect(detectionOrgOn(1, 0, new Date())).toBe(true)
    expect(detectionOrgOn(1, from, new Date((from - 1) * 1000))).toBe(false)
    expect(detectionOrgOn(1, from, new Date(from * 1000))).toBe(true)
  })
  it('shows the date as an instant, and no date as null', () => {
    expect(onFromIso(0)).toBeNull()
    expect(onFromIso(from)).toBe('2026-12-19T00:00:00.000Z')
    expect(formatGovernanceValue('date', from)).toBe('2026-12-19')
    expect(formatGovernanceValue('date', 0)).toBe('No date')
  })
  it('refuses a detection stretch before the date as the switch being off', () => {
    const settings: WorkSourceSettings = {
      assistant: { org_on: false, opted_out: false, effective: false },
      detection: {
        org_on: false,
        opted_out: false,
        effective: false,
        on_from: '2026-12-19T00:00:00.000Z',
      },
    }
    expect(sourceRefusal(settings, 'detection')).toBe('source-off')
    expect(sourceRefusal(settings, 'person')).toBeNull()
  })
})

describe('the /work request body holds only the payload fields', () => {
  const body = {
    session_id: SESSION,
    activity: 'Development',
    use_case: 'Feature',
    work_item: 'repo#12',
    from: '2026-12-12T01:00:00Z',
    repo: FINGERPRINT,
    source: 'detection',
  }

  it('accepts exactly those fields', () => {
    expect(SetWorkBody.safeParse(body).success).toBe(true)
    expect(Object.keys(SetWorkBody.parse(body)).sort()).toEqual(Object.keys(body).sort())
  })

  it.each(['path', 'command', 'branch', 'commit', 'repo_name', 'remote', 'cwd', 'prompt'])(
    'refuses a %s field',
    (field) => {
      expect(SetWorkBody.safeParse({ ...body, [field]: 'x' }).success).toBe(false)
    },
  )

  it('takes the repo only as a 64-character fingerprint', () => {
    expect(SetWorkBody.safeParse({ ...body, repo: 'Insight/repo' }).success).toBe(false)
    expect(SetWorkBody.safeParse({ ...body, repo: 'A'.repeat(64) }).success).toBe(false)
    expect(SetWorkBody.safeParse({ ...body, repo: 'a'.repeat(63) }).success).toBe(false)
  })

  it('takes a null activity only from detection, with no use case and no delivery mark', () => {
    const clear = { ...body, activity: null, use_case: undefined }
    expect(SetWorkBody.safeParse(clear).success).toBe(true)
    expect(SetWorkBody.safeParse({ ...clear, use_case: 'Feature' }).success).toBe(false)
    expect(SetWorkBody.safeParse({ ...clear, delivered: true }).success).toBe(false)
    for (const source of ['person', 'orchestrator', 'assistant']) {
      expect(SetWorkBody.safeParse({ ...clear, source }).success).toBe(false)
    }
  })
})
