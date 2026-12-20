import { sql, type SQL } from 'drizzle-orm'

export const utcMonthStartOf = (at: SQL): SQL => sql`date_trunc('month', ${at} AT TIME ZONE 'UTC')`

const utcMonthRange = (monthStart: SQL): SQL =>
  sql`tstzrange(${monthStart} AT TIME ZONE 'UTC', (${monthStart} + interval '1 month') AT TIME ZONE 'UTC', '[)')`

// why(invariant): a project budget is an amount a month, in force in full in every UTC month its '[)' range touches (SPEC "Budgets are amounts a month"); in a month only the latest-starting baseline touching it counts (the one the manager set last; ties by creation, then id), so a budget changed mid-month reads as the new amount, not both added, and every top-up touching the month adds on top.
// why(invariant): monthStart is a UTC month start as a timestamp without time zone; the rows are one budget_usd column for a LATERAL join, none when nothing touches the month.
export function poolRowsOfMonth(projectId: SQL, monthStart: SQL): SQL {
  const month = utcMonthRange(monthStart)
  return sql`(SELECT b.budget_usd FROM allocation b
               WHERE b.scope_type = 'project' AND b.scope_id = ${projectId} AND b.teammate_id IS NULL
                 AND b.allocation_kind = 'baseline' AND b.effective && ${month}
               ORDER BY lower(b.effective) DESC NULLS LAST, b.created_at DESC, b.id DESC
               LIMIT 1)
             UNION ALL
             SELECT t.budget_usd FROM allocation t
              WHERE t.scope_type = 'project' AND t.scope_id = ${projectId} AND t.teammate_id IS NULL
                AND t.allocation_kind = 'top-up' AND t.effective && ${month}`
}

// why(invariant): NULL, not 0, when no baseline or top-up touches the month, so a reader can tell no budget from a $0 one.
export const projectMonthBudget = (projectId: SQL, monthStart: SQL): SQL =>
  sql`(SELECT SUM(pm.budget_usd) FROM (${poolRowsOfMonth(projectId, monthStart)}) pm)`

// why(invariant): the UTC months a '[)' window touches, as month starts for poolRowsOfMonth: the month holding its start through the month holding its last instant, so a window ending at a month's first instant leaves that month out; a window ending at or before its start (a future month clamped to now) is its start's month.
export const utcMonthsOfWindow = (window: { startIso: string; endIso: string }): SQL =>
  sql`generate_series(${utcMonthStartOf(sql`${window.startIso}::timestamptz`)}, ${utcMonthStartOf(sql`greatest(${window.startIso}::timestamptz, ${window.endIso}::timestamptz - interval '1 microsecond')`)}, interval '1 month')`

// why(invariant): a chosen period's budget is the budgets of the UTC months it touches added up, each by the one month rule (poolRowsOfMonth), so a one-month window is that month's budget and a two-month report counts both months; the rows are one budget_usd column for a LATERAL join.
export function poolRowsOfWindow(projectId: SQL, window: { startIso: string; endIso: string }): SQL {
  return sql`SELECT wc.budget_usd FROM ${utcMonthsOfWindow(window)} AS wm(ms) CROSS JOIN LATERAL (${poolRowsOfMonth(projectId, sql`wm.ms`)}) wc`
}

// why(invariant): the UTC months an inclusive span of UTC days touches, the same months utcMonthsOfWindow gives for [fromDay 00:00, the day after toDay 00:00), passed as days so a reader of whole days sends no instants.
export const utcMonthsOfDays = (fromDay: string, toDay: string): SQL =>
  sql`generate_series(date_trunc('month', ${fromDay}::date::timestamp), date_trunc('month', greatest(${fromDay}::date, ${toDay}::date)::timestamp), interval '1 month')`
