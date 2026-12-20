import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { INGEST_ONLY_TOOLS, PROVIDER_DAY_GRAIN_TOOLS, SOURCE_KEYS, PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'

let t: TestDb
beforeAll(async () => { t = await startTestDb() }, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

const ALL_TOOLS = new Set(SOURCE_KEYS.flatMap((k) => PROVIDER_CAPABILITIES[k].tools))

// why(invariant): a list is a lane tool list by the look of its items (a tool name starts with a provider family), not by whether the table knows them, so a list of tools the table does not know is read and fails, and never dropped.
const LANE_TOOL_LOOKING = /^(claude|copilot|codex|m365|openai|github)(-|$)/

export function toolLists(def: string): string[][] {
  const lists: string[][] = []
  for (const m of def.matchAll(/ARRAY\[([^\]]*)\]/g)) {
    const items = [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!)
    if (items.some((i) => ALL_TOOLS.has(i) || LANE_TOOL_LOOKING.test(i))) lists.push([...new Set(items)].sort())
  }
  return lists
}

// why(invariant): what each view must hold is stated here and counted, so a comparison that read no list at all is a failure. v_resolved_usage reads its tools through v_complete_usage and holds none of its own; a list that appears in it must be one of the two the table defines.
const EXPECTED: Record<string, { ingest: number; dayGrain: number }> = {
  v_complete_usage: { ingest: 5, dayGrain: 1 },
  v_resolved_usage: { ingest: 0, dayGrain: 0 },
}

describe('the view tool lists equal the capability table', () => {
  it.each(Object.keys(EXPECTED))('%s', async (view) => {
    const [row] = await t.client<{ d: string }[]>`SELECT pg_get_viewdef(${view}::regclass) AS d`
    const lists = toolLists(row!.d)
    const ingest = [...INGEST_ONLY_TOOLS].sort()
    const dayGrain = [...PROVIDER_DAY_GRAIN_TOOLS].sort()
    for (const l of lists) expect([ingest, dayGrain], `unexpected tool list ${l.join(',')} in ${view}`).toContainEqual(l)
    expect(lists.filter((l) => l.join() === ingest.join()).length, `ingest-only lists in ${view}`).toBe(EXPECTED[view]!.ingest)
    expect(lists.filter((l) => l.join() === dayGrain.join()).length, `day-grain lists in ${view}`).toBe(EXPECTED[view]!.dayGrain)
    expect(lists.length, `tool lists in ${view}`).toBe(EXPECTED[view]!.ingest + EXPECTED[view]!.dayGrain)
  })

  it('the extractor sees a drifted list', () => {
    const drifted = `x = ANY (ARRAY['claude-ai'::text, 'claude-cowork'::text])`
    expect(toolLists(drifted)).toEqual([['claude-ai', 'claude-cowork']])
    expect([[...INGEST_ONLY_TOOLS].sort()]).not.toContainEqual(toolLists(drifted)[0])
  })

  it('the extractor keeps a list of tools the table does not know', () => {
    expect(toolLists(`x = ANY (ARRAY['claude-newthing'::text, 'copilot-newthing'::text])`)).toEqual([['claude-newthing', 'copilot-newthing']])
    expect(toolLists(`x = ANY (ARRAY['draft'::text, 'final'::text])`)).toEqual([])
  })
})
