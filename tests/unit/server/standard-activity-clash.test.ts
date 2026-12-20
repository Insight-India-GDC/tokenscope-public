import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { refuseStandardActivityName } from '../../../server/utils/standard-activity-clash'

const dialect = new PgDialect()

function recording() {
  const statements: string[] = []
  const exec = {
    execute: async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
      statements.push(dialect.sqlToQuery(q).sql)
      return []
    },
  }
  return { exec: exec as never, statements }
}

describe('refuseStandardActivityName', () => {
  it.each([[null], ['9a1e0000-0000-4000-8000-000000000001']])('takes the name lock before it reads, for region %s', async (regionId) => {
    const { exec, statements } = recording()
    await refuseStandardActivityName(exec, regionId, ' Review ')
    expect(statements[0]).toContain('pg_advisory_xact_lock')
    expect(statements[0]).toContain('lower(btrim(')
    expect(statements[1]).toContain('FROM activity_type')
  })
})
