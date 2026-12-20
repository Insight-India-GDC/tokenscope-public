// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  parseLogAnalyticsRows,
  buildSessionUsageKql,
  buildSessionUsageKqlGenAI,
} from '../../../server/azure/reader'
import {
  bindingAt,
  isFingerprint,
  type BindingInterval,
} from '../../../server/usage/auto-placement'

const COLS = ['TokenType', 'Tokens', 'TsEvent', 'Model', 'RepoFingerprint', 'LaunchCodeHash']
const FP = 'ab'.repeat(32)

describe('the repo fingerprint and launch claim on a usage record', () => {
  it('are read from their columns', () => {
    const [rec] = parseLogAnalyticsRows(COLS, [
      ['input', 5, '2026-07-02T09:00:00Z', 'm', FP, 'h-launch'],
    ])
    expect(rec).toMatchObject({ repoFingerprint: FP, launchCodeHash: 'h-launch' })
  })

  it('drops a fingerprint that is not 64 lower-case hex, and empty values', () => {
    const [bad] = parseLogAnalyticsRows(COLS, [
      ['input', 5, '2026-07-02T09:00:00Z', 'm', 'acme/web-app', ''],
    ])
    expect(bad).not.toHaveProperty('repoFingerprint')
    expect(bad).not.toHaveProperty('launchCodeHash')
    const [upper] = parseLogAnalyticsRows(COLS, [
      ['input', 5, '2026-07-02T09:00:00Z', 'm', FP.toUpperCase(), ''],
    ])
    expect(upper).not.toHaveProperty('repoFingerprint')
  })

  it('both query builders read them from the resource attributes', () => {
    for (const kql of [
      buildSessionUsageKql('00000000-0000-4000-8000-000000000001'),
      buildSessionUsageKqlGenAI('00000000-0000-4000-8000-000000000001'),
    ]) {
      expect(kql).toContain("_repofp = tostring(ResourceAttributes['repo.fingerprint'])")
      expect(kql).toContain("_launch = tostring(ResourceAttributes['tokenscope.launch_code_hash'])")
    }
  })
})

describe('bindingAt', () => {
  const history: BindingInterval[] = [
    { projectId: 'p1', codeHash: 'h1', fromMs: 1000, toMs: 2000 },
    { projectId: 'p2', codeHash: 'h2', fromMs: 2000, toMs: null },
  ]
  it('resolves the binding live at the record time, so a change reaches only later work', () => {
    expect(bindingAt(history, 999)).toBeNull()
    expect(bindingAt(history, 1000)?.projectId).toBe('p1')
    expect(bindingAt(history, 1999)?.projectId).toBe('p1')
    expect(bindingAt(history, 2000)?.projectId).toBe('p2')
    expect(bindingAt(undefined, 1500)).toBeNull()
  })
  it('isFingerprint accepts only 64 lower-case hex', () => {
    expect(isFingerprint(FP)).toBe(true)
    expect(isFingerprint(FP.slice(1))).toBe(false)
    expect(isFingerprint(null)).toBe(false)
  })
})
