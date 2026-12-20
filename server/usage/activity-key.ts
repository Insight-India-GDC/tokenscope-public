import { sql, type SQL } from 'drizzle-orm'

// why(invariant): activity text written before the vocabulary matcher can hold one activity in several capitals ("review", "Review"), and the stored text is in frozen and snapshotted tables, so readers group it case-blind instead of rewriting it. Group by activityKey, then name the group with activityLabel one level up, once per group, never per row.
export const activityKey = (col: SQL): SQL => sql`lower(NULLIF(btrim(${col}), ''))`

// why(invariant): a name outside the vocabulary is spelled from the key alone, so every group and every later fold of one activity carries the same text.
export const activityLabel = (key: SQL): SQL =>
  sql`COALESCE((SELECT at.label FROM activity_type at WHERE lower(at.label) = ${key} ORDER BY at.is_active DESC, at.label LIMIT 1), (SELECT i.label FROM activity_preset_item i WHERE lower(i.label) = ${key} ORDER BY i.label LIMIT 1), upper(left(${key}, 1)) || substr(${key}, 2))`

// why(invariant): reports that add budgets on different presets together read a preset tag as the enterprise tag it rolls up to; join this on the usage alias (`u`, with a project_id) and group by activityRollupKey, so the totals add up across budgets. A tag the project's preset does not list is read as it is written.
export const ACTIVITY_ROLLUP_JOIN: SQL = sql`LEFT JOIN (
    SELECT pr.id AS rl_project_id, lower(i.label) AS rl_k, at.label AS rolled
      FROM project pr
      JOIN activity_preset_item i ON i.preset_id = pr.activity_preset_id
      JOIN activity_type at ON at.id = i.rolls_up_to
  ) rl ON rl.rl_project_id = u.project_id AND rl.rl_k = lower(btrim(u.activity))`

export const activityRollupText: SQL = sql`COALESCE(rl.rolled, btrim(u.activity))`
