import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay } from '../../shared/reports/clock'
import { namedPercent } from './copilot-repo-names'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export interface CopilotRepoNaming {
  month: string
  items_total: number
  items_named: number
  percent: number | null
}

// why(invariant): the last full UTC month, from the day the server resolved; the first of this month minus one day lands in last month.
export function lastFullUtcMonthStart(today: string): string {
  return `${shiftUtcDay(`${today.slice(0, 7)}-01`, -1).slice(0, 7)}-01`
}

export async function loadCopilotRepoNaming(
  db: AnyDb,
  today: string,
  enterpriseId?: string,
): Promise<CopilotRepoNaming> {
  const month = lastFullUtcMonthStart(today)
  const rows = await db.execute<{ items_total: string | null; items_named: string | null }>(sql`
    SELECT sum(items_total)::text AS items_total, sum(items_named)::text AS items_named
      FROM copilot_repo_naming_month
     WHERE month = ${month}::date
       AND (${enterpriseId ?? null}::uuid IS NULL OR provider_enterprise_id = ${enterpriseId ?? null}::uuid)
  `)
  const r = [...rows][0]
  const itemsTotal = Number(r?.items_total ?? 0)
  const itemsNamed = Number(r?.items_named ?? 0)
  return { month, items_total: itemsTotal, items_named: itemsNamed, percent: namedPercent(itemsTotal, itemsNamed) }
}
