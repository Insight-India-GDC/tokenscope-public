import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { projectMonthBudget } from '../projects/pool-month'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): per-developer caps are written over the focused baseline's own range, so the pool they are set against is the largest of that range's UTC months, each read by the one month rule (projectMonthBudget): in a month where a later baseline was set, that baseline's amount counts, never both.
// why(invariant): the month budget changes only in a month where a pool allocation starts or the month after one ends, so those months (and, for a range open at the start, one month before the first of them) are the only ones read, and an open-ended range needs no bound on a month series.
export async function projectPoolCents(db: AnyDb, projectId: string, effective: string, baselineBudgetUsd: string): Promise<number> {
  const [row] = await db.execute<{ total: string | null }>(sql`
    WITH f AS (
      SELECT CASE WHEN lower_inf(x.r) OR NOT isfinite(lower(x.r)) THEN NULL ELSE date_trunc('month', lower(x.r) AT TIME ZONE 'UTC') END AS m0,
             CASE WHEN upper_inf(x.r) OR NOT isfinite(upper(x.r)) THEN NULL
                  ELSE date_trunc('month', (upper(x.r) - interval '1 microsecond') AT TIME ZONE 'UTC') + interval '1 month' END AS m1
        FROM (SELECT ${effective}::tstzrange AS r) x
       WHERE NOT isempty(x.r)
    ),
    ev AS (
      SELECT e.m
        FROM f
        JOIN allocation a ON a.scope_type = 'project' AND a.scope_id = ${projectId}::uuid AND a.teammate_id IS NULL
                         AND a.allocation_kind IN ('baseline', 'top-up')
                         AND a.effective && tstzrange(f.m0 AT TIME ZONE 'UTC', f.m1 AT TIME ZONE 'UTC', '[)')
        CROSS JOIN LATERAL (VALUES
          (CASE WHEN lower_inf(a.effective) OR NOT isfinite(lower(a.effective)) THEN NULL ELSE date_trunc('month', lower(a.effective) AT TIME ZONE 'UTC') END),
          (CASE WHEN upper_inf(a.effective) OR NOT isfinite(upper(a.effective)) THEN NULL
                ELSE date_trunc('month', (upper(a.effective) - interval '1 microsecond') AT TIME ZONE 'UTC') + interval '1 month' END)
        ) AS e(m)
       WHERE e.m IS NOT NULL
         AND (f.m0 IS NULL OR e.m >= f.m0) AND (f.m1 IS NULL OR e.m < f.m1)
    ),
    cand AS (
      SELECT m FROM ev
      UNION
      SELECT COALESCE(LEAST((SELECT min(m) FROM ev), f.m1) - interval '1 month', timestamp '2000-01-01')
        FROM f WHERE f.m0 IS NULL
    )
    SELECT MAX(s.usd)::text AS total
      FROM (SELECT ${projectMonthBudget(sql`${projectId}::uuid`, sql`cand.m`)} AS usd FROM cand) s
  `)
  return Math.round(Number(row?.total ?? baselineBudgetUsd) * 100)
}
