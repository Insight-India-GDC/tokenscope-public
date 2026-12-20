import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import {
  mapProductToTool,
  isKnownProduct,
  isNonCodeClaudeTool,
  toolLabel,
  CLAUDE_CODE_TOOL,
  CLAUDE_OTHER_TOOL,
  NON_CODE_CLAUDE_TOOLS,
  CLAUDE_FAMILY_TOOLS,
  CLAUDE_TOOL_LABELS,
  INGEST_ONLY_USAGE_TOOLS,
} from '../../../shared/usage/surface'
import { GITHUB_USAGE_VIEW_TOOLS, COPILOT_AGENT_TOOL } from '../../../shared/usage/github-surface'

const DOCUMENTED: Array<[product: string, tool: string]> = [
  ['claude_code', 'claude-code'],
  ['chat', 'claude-ai'],
  ['cowork', 'claude-cowork'],
  ['office_agent', 'claude-office'],
  ['claude_in_chrome', 'claude-chrome'],
  ['claude_design', 'claude-design'],
  ['claude-in-slack', 'claude-slack'],
  ['claude_in_slack', 'claude-slack'],
]

describe('mapProductToTool', () => {
  it.each(DOCUMENTED)('documented product %s → %s', (product, tool) => {
    expect(mapProductToTool(product)).toBe(tool)
  })

  it('BOTH Slack spellings collapse onto the ONE claude-slack lane', () => {
    expect(mapProductToTool('claude-in-slack')).toBe('claude-slack')
    expect(mapProductToTool('claude_in_slack')).toBe('claude-slack')
  })

  it("the API's own 'other' bucket → claude-other (a labelled lane, not a drop)", () => {
    expect(mapProductToTool('other')).toBe(CLAUDE_OTHER_TOOL)
  })

  it('an unknown / future product → claude-other (open enum, never re-collapsed)', () => {
    expect(mapProductToTool('weird_new_surface')).toBe(CLAUDE_OTHER_TOOL)
    expect(mapProductToTool('claude_api')).toBe(CLAUDE_OTHER_TOOL)
    expect(mapProductToTool('copilot')).toBe(CLAUDE_OTHER_TOOL)
  })

  it('null / undefined / empty product → claude-other (total function, no throw)', () => {
    expect(mapProductToTool(null)).toBe(CLAUDE_OTHER_TOOL)
    expect(mapProductToTool(undefined)).toBe(CLAUDE_OTHER_TOOL)
    expect(mapProductToTool('')).toBe(CLAUDE_OTHER_TOOL)
  })

  it('is case-sensitive — the wire enum is lowercase, a cased variant is UNKNOWN', () => {
    expect(mapProductToTool('Chat')).toBe(CLAUDE_OTHER_TOOL)
    expect(mapProductToTool('CLAUDE_CODE')).toBe(CLAUDE_OTHER_TOOL)
  })
})

describe('isKnownProduct', () => {
  it.each(DOCUMENTED.map(([p]) => p))('%s is known', (product) => {
    expect(isKnownProduct(product)).toBe(true)
  })

  it("'other', unknown, null and undefined are NOT known (the poller reports them)", () => {
    expect(isKnownProduct('other')).toBe(false)
    expect(isKnownProduct('weird_new_surface')).toBe(false)
    expect(isKnownProduct(null)).toBe(false)
    expect(isKnownProduct(undefined)).toBe(false)
    expect(isKnownProduct('')).toBe(false)
  })
})

describe('lane sets', () => {
  it('CLAUDE_FAMILY_TOOLS = claude-code + every non-Code lane (the prune scope)', () => {
    expect(CLAUDE_FAMILY_TOOLS).toEqual([CLAUDE_CODE_TOOL, ...NON_CODE_CLAUDE_TOOLS])
  })

  it('NON_CODE_CLAUDE_TOOLS covers every non-Code mapping target + the fallback, no dupes', () => {
    const targets = new Set(DOCUMENTED.map(([, t]) => t).filter((t) => t !== CLAUDE_CODE_TOOL))
    targets.add(CLAUDE_OTHER_TOOL)
    expect(new Set(NON_CODE_CLAUDE_TOOLS)).toEqual(targets)
    expect(new Set(NON_CODE_CLAUDE_TOOLS).size).toBe(NON_CODE_CLAUDE_TOOLS.length)
  })

  it('every product maps INTO the claude family (nothing can escape the prune scope)', () => {
    for (const [product] of DOCUMENTED) {
      expect(CLAUDE_FAMILY_TOOLS).toContain(mapProductToTool(product))
    }
    expect(CLAUDE_FAMILY_TOOLS).toContain(mapProductToTool('anything-else'))
  })

  it('isNonCodeClaudeTool: true for every non-Code lane, false for claude-code / copilot-cli / null', () => {
    for (const tool of NON_CODE_CLAUDE_TOOLS) expect(isNonCodeClaudeTool(tool)).toBe(true)
    expect(isNonCodeClaudeTool(CLAUDE_CODE_TOOL)).toBe(false)
    expect(isNonCodeClaudeTool('copilot-cli')).toBe(false)
    expect(isNonCodeClaudeTool(null)).toBe(false)
    expect(isNonCodeClaudeTool(undefined)).toBe(false)
  })
})

describe('labels', () => {
  it('every claude-family lane has a human-readable label', () => {
    for (const tool of CLAUDE_FAMILY_TOOLS) {
      const label = CLAUDE_TOOL_LABELS[tool]
      expect(label, `missing label for lane ${tool}`).toBeTruthy()
      expect(label).not.toBe(tool)
    }
  })

  it('toolLabel falls back to the raw tool string for unlabelled lanes', () => {
    expect(toolLabel(CLAUDE_CODE_TOOL)).toBe('Claude Code')
    expect(toolLabel('claude-ai')).toBe('Claude Chat')
    expect(toolLabel('copilot-cli')).toBe('copilot-cli')
  })
})

describe('migration 0084 pin (the TS↔SQL drift guard)', () => {
  const MIGRATION = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0084_teammate_usage_daily_exclude_noncode_surfaces.sql',
  )

  it("the view's a.tool NOT IN list == ['copilot-cli', ...NON_CODE_CLAUDE_TOOLS] EXACTLY", () => {
    const raw = readFileSync(MIGRATION, 'utf8')
    const stripped = raw.replace(/--[^\n]*/g, '')
    const clause = stripped.match(/a\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)
    expect(clause, 'migration 0084 must carry an `a.tool NOT IN (...)` exclusion').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual(['copilot-cli', ...NON_CODE_CLAUDE_TOOLS])
  })

  it('the exclusion appears in the actual_spend branch of v_teammate_usage_daily', () => {
    const raw = readFileSync(MIGRATION, 'utf8')
    expect(raw).toContain('CREATE VIEW v_teammate_usage_daily')
    expect(raw).toContain('FROM actual_spend a')
  })
})

describe('migration 0086 pin (the TS↔SQL drift guard, deployed view)', () => {
  const MIGRATION = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0086_teammate_usage_daily_copilot_agent_lane.sql',
  )

  it("the view's a.tool NOT IN list == [...GITHUB_USAGE_VIEW_TOOLS, ...NON_CODE_CLAUDE_TOOLS] EXACTLY", () => {
    const raw = readFileSync(MIGRATION, 'utf8')
    const stripped = raw.replace(/--[^\n]*/g, '')
    const clause = stripped.match(/a\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)
    expect(clause, 'migration 0086 must carry an `a.tool NOT IN (...)` exclusion').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual([...GITHUB_USAGE_VIEW_TOOLS, ...NON_CODE_CLAUDE_TOOLS])
  })

  it('the copilot branch lanes by category: coding agent → copilot-agent, default → copilot-cli', () => {
    const raw = readFileSync(MIGRATION, 'utf8')
    expect(raw).toContain('CREATE OR REPLACE VIEW v_teammate_usage_daily')
    expect(raw).toMatch(
      /CASE WHEN r\.category = 'copilot_coding_agent' THEN 'copilot-agent' ELSE 'copilot-cli' END/,
    )
  })
})

describe('migration 0101 pin (the TS↔SQL drift guard, deployed views)', () => {
  const MIGRATION = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0101_usage_completeness_ingest_only_arm.sql',
  )
  const raw = readFileSync(MIGRATION, 'utf8')
  const stripped = raw.replace(/--[^\n]*/g, '')
  const HISTORICAL_0101_INGEST_ONLY = [COPILOT_AGENT_TOOL, ...NON_CODE_CLAUDE_TOOLS]

  it("A1: v_teammate_usage_daily's actual_spend branch (a.tool NOT IN) == [...GITHUB_USAGE_VIEW_TOOLS] EXACTLY — the seven non-Code tools are GONE from this exclusion", () => {
    const clause = stripped.match(/a\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)
    expect(clause, '0101 must carry an `a.tool NOT IN (...)` exclusion on the actual_spend branch').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual([...GITHUB_USAGE_VIEW_TOOLS])
    expect(literals).not.toEqual([...GITHUB_USAGE_VIEW_TOOLS, ...NON_CODE_CLAUDE_TOOLS])
  })

  it('A3: v_complete_usage arm 1 (attribution_record, ar.tool NOT IN) == the 0101 ingest-only list EXACTLY (historical)', () => {
    const clause = stripped.match(/ar\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)
    expect(clause, '0101 must carry an `ar.tool NOT IN (...)` exclusion on the attribution_record arm').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual([...HISTORICAL_0101_INGEST_ONLY])
  })

  it('A3: v_complete_usage arm 2 (unaccounted_usage, uu.tool NOT IN) == the 0101 ingest-only list EXACTLY (historical)', () => {
    const clause = stripped.match(/uu\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)
    expect(clause, '0101 must carry a `uu.tool NOT IN (...)` exclusion on the unaccounted_usage arm').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual([...HISTORICAL_0101_INGEST_ONLY])
  })

  it('A3: v_complete_usage arm 3 (v_teammate_usage_daily, vtd.tool IN) == the 0101 ingest-only list EXACTLY (historical) — the ONLY arm that INCLUDES this set', () => {
    const clause = stripped.match(/vtd\.tool\s+IN\s*\(([^)]*)\)/)
    expect(clause, '0101 must carry a `vtd.tool IN (...)` inclusion on the third arm').not.toBeNull()
    const literals = [...clause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(literals).toEqual([...HISTORICAL_0101_INGEST_ONLY])
  })

  it('INGEST_ONLY_USAGE_TOOLS is the non-Code Claude surfaces only: the coding agent became taggable', () => {
    expect(INGEST_ONLY_USAGE_TOOLS).toEqual([...NON_CODE_CLAUDE_TOOLS])
    expect(INGEST_ONLY_USAGE_TOOLS).not.toContain(COPILOT_AGENT_TOOL)
    expect(INGEST_ONLY_USAGE_TOOLS).not.toContain('copilot-cli')
  })

  it('the three v_complete_usage arms are structurally disjoint BY THIS FILE: arm 1/2 exclude, arm 3 includes, the SAME literal list', () => {
    const literalsOf = (m: RegExpMatchArray) => [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!)
    const arm1 = literalsOf(stripped.match(/ar\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)!)
    const arm2 = literalsOf(stripped.match(/uu\.tool\s+NOT\s+IN\s*\(([^)]*)\)/)!)
    const arm3 = literalsOf(stripped.match(/vtd\.tool\s+IN\s*\(([^)]*)\)/)!)
    expect(arm1).toEqual(arm2)
    expect(arm1).toEqual(arm3)
  })

  it('carries the new usage_provenance column with the three canonical literal values', () => {
    expect(raw).toContain("'otel-emitted'::text AS usage_provenance")
    expect(raw).toContain("'api-reconciled'::text AS usage_provenance")
    expect(raw).toContain("'provider-usage'::text AS usage_provenance")
  })

  it('backs up ingest-only unaccounted_usage rows before deleting them (§8.4 rollback evidence)', () => {
    expect(raw).toContain('CREATE TABLE unaccounted_usage_0101_ingest_only_backup AS')
    expect(raw).toMatch(/CREATE TABLE unaccounted_usage_0101_ingest_only_backup AS\s*\nSELECT \* FROM unaccounted_usage/)
    expect(raw).toContain('DELETE FROM unaccounted_usage')
  })

  it('adds the historical-homing dimension snapshot columns to actual_spend, nullable, with a legacy-current-placement backfill', () => {
    expect(raw).toContain('ADD COLUMN region_id uuid REFERENCES region(id)')
    expect(raw).toContain('ADD COLUMN org_unit_id uuid REFERENCES org_unit(id)')
    expect(raw).toContain('ADD COLUMN cost_owning_unit_id uuid REFERENCES org_unit(id)')
    expect(raw).toContain('ADD COLUMN dimension_source text')
    expect(raw).toContain("dimension_source = 'legacy-current-placement'")
  })
})

describe('migration 0243 pin (the coding agent is taggable: the live v_complete_usage lists)', () => {
  const MIGRATION = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0243_copilot_agent_taggable.sql',
  )
  const raw = readFileSync(MIGRATION, 'utf8')
  const stripped = raw.replace(/--[^\n]*/g, '')
  const literalsOf = (m: RegExpMatchArray | null) => [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!)

  it('arm 1 and arms 2a/2b exclude exactly INGEST_ONLY_USAGE_TOOLS', () => {
    expect(literalsOf(stripped.match(/ar\.tool\s+NOT\s+IN\s*\(([^)]*)\)/))).toEqual([...INGEST_ONLY_USAGE_TOOLS])
    const arms = [...stripped.matchAll(/uu\.tool\s+NOT\s+IN\s*\(([^)]*)\)/g)]
    expect(arms).toHaveLength(2)
    for (const m of arms) expect(literalsOf(m)).toEqual([...INGEST_ONLY_USAGE_TOOLS])
  })

  it('the provider-days arm includes exactly INGEST_ONLY_USAGE_TOOLS unconditionally; the coding agent only while no rest-of-day row exists', () => {
    expect(literalsOf(stripped.match(/vtd\.tool\s+IN\s*\(([^)]*)\)/))).toEqual([...INGEST_ONLY_USAGE_TOOLS])
    expect(stripped).toMatch(/vtd\.tool = 'copilot-agent' OR EXISTS/)
  })

  it('keeps the provider-day model_gap_reason for the agent and leaves the resolved views alone', () => {
    expect(stripped).toContain("pd.tool IN ('copilot-agent', 'copilot-cli', 'm365-copilot') THEN 'provider-day-grain'")
    expect(stripped).not.toContain('v_resolved_usage')
  })

  it('writes the coding agent rows only for open months, above the archive floor, and never overwrites a row', () => {
    expect(stripped).toContain('reporting_snapshot rs')
    expect(stripped).toContain('rs.closed_at IS NOT NULL')
    expect(stripped).toContain('archived_through FROM provider_usage_archive_state')
    expect(stripped).toContain('ON CONFLICT DO NOTHING')
    expect(stripped).toContain('INSERT INTO usage_rollup_refresh')
  })
})
