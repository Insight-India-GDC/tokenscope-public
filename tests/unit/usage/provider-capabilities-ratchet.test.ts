import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkProviderNames, countProviderNames, scanProviderNames } from './spend-scan'

const baseline = (JSON.parse(readFileSync(join(__dirname, 'provider-capabilities-baseline.json'), 'utf8')) as {
  files: Record<string, number>
}).files

describe('provider names ratchet', () => {
  it('no file names a provider tool or surface more than its baseline', () => {
    const problems = checkProviderNames(scanProviderNames(), baseline)
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('the rule, on synthetic scans', () => {
    const scan = (n: number) => new Map([['server/a.ts', n]])
    expect(checkProviderNames(scan(1), {}).join()).toContain('provider-capabilities.ts')
    expect(checkProviderNames(scan(3), { 'server/a.ts': 2 }).join()).toContain('extend the table')
    expect(checkProviderNames(scan(1), { 'server/a.ts': 2 }).join()).toContain('lower the baseline')
    expect(checkProviderNames(scan(2), { 'server/a.ts': 2 })).toEqual([])
    expect(checkProviderNames(new Map(), { 'server/a.ts': 2 }).join()).toContain('no longer names a provider')
  })

  it('counts a tool in quotes and a tool constant, and not the table', () => {
    const scanned = scanProviderNames()
    expect(scanned.has('shared/usage/provider-capabilities.ts')).toBe(false)
    expect(scanned.get('server/usage/complete-spend.ts') ?? 0).toBeGreaterThan(0)
  })

  it('counts a decision on a provider family or a surface, not only a quoted tool', () => {
    expect(countProviderNames("const a = tools.find((t) => t.tool === 'github')")).toBe(1)
    expect(countProviderNames("v-if=\"p.tool !== 'microsoft'\"")).toBe(1)
    expect(countProviderNames('WHERE v.surface <> \'interactive\' AND x')).toBe(1)
    expect(countProviderNames("if (row.surface === 'coding-agent') return")).toBe(1)
    expect(countProviderNames("const a = tools.find((t) => t.tool === copilotProvider)")).toBe(0)
  })
})
