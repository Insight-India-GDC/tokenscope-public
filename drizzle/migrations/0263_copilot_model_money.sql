-- 0263: Copilot money at model grain, from GitHub billing (App mode).
--
-- 1. provider_usage_fact_github_money_grain_chk (0120, recreated on the partitioned parent by 0189) forbade any GitHub row
--    carrying both a model and a cost, because the only source then was the day-grain metrics report. GitHub billing prices
--    each model, so a row whose cost type marks a billing item ('ai-credits-billed:<surface>') may now carry both. Every other
--    GitHub row keeps the old rule. COALESCE closes the NULL case: a CHECK passes when its expression is NULL, so a missing cost
--    type must read as false, not as unknown.
--
-- 2. v_copilot_surface_daily marked a row "App mode" whenever its raw held the metrics record, which made surfaces_used non-NULL
--    and hid the surface title and the project's surface split. A row built from billing items is priced per surface, so it is
--    no longer App mode; the metrics-line fallback is unchanged. The view is migration 0242's with that one predicate added.
--
-- Safe to run again.

ALTER TABLE provider_usage_fact DROP CONSTRAINT IF EXISTS provider_usage_fact_github_money_grain_chk;
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_github_money_grain_chk
  CHECK (
    provider <> 'github'
    OR model IS NULL
    OR cost_usd IS NULL
    OR COALESCE(cost_type LIKE 'ai-credits-billed:%', false)
  );

CREATE OR REPLACE VIEW v_copilot_surface_daily
WITH (security_invoker = true) AS
  SELECT
    cur.teammate_id,
    cur.period_date AS day,
    cur.tool,
    cur.surface,
    SUM(cur.actual_usd)::numeric(14, 6) AS usage_usd,
    CASE WHEN bool_or(cur.app_mode) THEN array_remove(ARRAY[
      CASE WHEN bool_or(cur.app_mode AND COALESCE('interactive' = ANY(cur.surfaces), false)) THEN 'interactive' END,
      CASE WHEN bool_or(cur.app_mode AND COALESCE('code-review' = ANY(cur.surfaces), false)) THEN 'code-review' END,
      CASE WHEN bool_or(cur.app_mode AND COALESCE('coding-agent' = ANY(cur.surfaces), false)) THEN 'coding-agent' END
    ], NULL) END AS surfaces_used
  FROM (
    SELECT DISTINCT ON (r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id)
      r.teammate_id, r.period_date, r.actual_usd, r.surfaces,
      (jsonb_path_exists(r.raw, 'lax $[*].record')
       AND NOT jsonb_path_exists(r.raw, 'lax $[*].via ? (@ == "app-billing")')) AS app_mode,
      CASE WHEN r.category = 'copilot_coding_agent' THEN 'copilot-agent' ELSE 'copilot-cli' END AS tool,
      CASE r.category WHEN 'copilot_coding_agent' THEN 'coding-agent'
                      WHEN 'copilot_code_review' THEN 'code-review'
                      ELSE 'interactive' END AS surface
    FROM reconciliation_record r
    WHERE r.provider = 'github'
      AND r.scope = 'teammate'
      AND r.teammate_id IS NOT NULL
      AND r.status NOT IN ('rejected', 'superseded')
    ORDER BY r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id,
             CASE r.status WHEN 'applied' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END,
             r.computed_at DESC
  ) cur
  GROUP BY cur.teammate_id, cur.period_date, cur.tool, cur.surface;

COMMENT ON VIEW v_copilot_surface_daily IS
  'Per-(teammate, day, tool, surface) Copilot usage from the live reconciliation_record row, the same row v_teammate_usage_daily picks, split by surface (interactive = CLI / IDE, code-review, coding-agent). usage_usd sums to v_teammate_usage_daily for the GitHub tools. surfaces_used is NULL for a row that prices its own surface (a classic-PAT row, or an App row built from GitHub billing items) and a non-NULL array for an App-mode metrics line, listing the surfaces the telemetry says the person used (possibly empty): labels, never a price split.';
