// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  CLASSIFICATION_NOTICE,
  classificationDateLine,
  healthMeets,
  percentLabel,
  ruleSentence,
} from '../../../shared/classification/copy'
import { lateDropGroup, share } from '../../../server/classification/health'
import type { ClassificationHealthRow } from '../../../shared/classification/rules'

const row = (over: Partial<ClassificationHealthRow>): ClassificationHealthRow => ({
  tool: 'claude-code',
  spend_usd: 100,
  with_project_usd: 90,
  with_activity_usd: 50,
  placed_share: 0.9,
  classified_share: 0.5,
  late_drops: 0,
  ...over,
})

describe('the words on the Classification page', () => {
  it('says what stays on the machine and what is sent, without claiming too much', () => {
    expect(CLASSIFICATION_NOTICE).toMatch(/never leave the machine/)
    expect(CLASSIFICATION_NOTICE).toMatch(/fingerprint/)
    expect(CLASSIFICATION_NOTICE).not.toMatch(/[—–]/)
  })

  it('names the date, or says it is on', () => {
    const fmt = (d: Date) => d.toISOString().slice(0, 10)
    expect(classificationDateLine('2026-12-19T00:00:00.000Z', fmt)).toBe(
      'Auto-classification turns on 2026-12-19',
    )
    expect(classificationDateLine(null, fmt)).toBe('Auto-classification is on')
  })

  it('reads a rule as a sentence', () => {
    expect(
      ruleSentence({
        field: 'path',
        match_type: 'glob',
        pattern: 'migrations/**',
        activity: 'Development',
        use_case: null,
      }),
    ).toBe('File path matches migrations/**: Development')
    expect(
      ruleSentence({
        field: 'branch',
        match_type: 'prefix',
        pattern: 'hotfix/',
        activity: 'Maintenance',
        use_case: 'Bug fix',
      }),
    ).toBe('Branch name starts with hotfix/: Maintenance, Bug fix')
  })
})

describe('health shares', () => {
  it('has no share without spend, and never above one', () => {
    expect(share(0, 0)).toBeNull()
    expect(share(5, 10)).toBe(0.5)
    expect(share(11, 10)).toBe(1)
    expect(percentLabel(null)).toBe('No spend yet')
    expect(percentLabel(0.456)).toBe('46%')
  })

  it('measures against the 80 and 60 percent targets', () => {
    const targets = { placed: 0.8, classified: 0.6 }
    expect(healthMeets(row({}), targets)).toEqual({ placed: true, classified: false })
    expect(healthMeets(row({ placed_share: null, classified_share: null }), targets)).toEqual({
      placed: null,
      classified: null,
    })
  })

  it('groups every Copilot surface as Copilot', () => {
    expect(lateDropGroup('claude-code')).toBe('claude-code')
    expect(lateDropGroup('copilot-cli')).toBe('copilot')
    expect(lateDropGroup('copilot-app')).toBe('copilot')
  })
})
