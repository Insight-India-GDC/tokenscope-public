// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { fetchProjectBudgets } from '../../../server/reporting/engine/budget-axis'

const IDS = ['9a1e0000-0000-4000-8000-000000000001', '9a1e0000-0000-4000-8000-000000000002']
const RANGE = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }

async function renderedQuery(): Promise<{ sql: string; params: unknown[] }> {
  const queries: SQL[] = []
  const tx = { execute: async (q: SQL) => { queries.push(q); return [] } } as never
  await fetchProjectBudgets(tx, IDS, RANGE)
  return new PgDialect().sqlToQuery(queries[0]!)
}

describe('fetchProjectBudgets project id list', () => {
  it('binds the whole id list as one typed uuid array parameter handed to ANY()', async () => {
    const { sql, params } = await renderedQuery()
    const arrays = params.filter((p) => Array.isArray(p))
    expect(arrays).toEqual([IDS])
    const n = params.indexOf(arrays[0]) + 1
    expect(sql).toContain(`= ANY($${n}::uuid[])`)
  })

  it('reads the months of the report window, never SQL now()', async () => {
    const { sql, params } = await renderedQuery()
    expect(params).toContain(RANGE.startIso)
    expect(params).toContain(RANGE.endIso)
    expect(sql).not.toMatch(/now\(\)/)
  })
})
