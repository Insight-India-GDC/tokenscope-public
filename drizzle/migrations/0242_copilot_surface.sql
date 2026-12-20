-- 0242: Copilot provider days split by surface (CLI / IDE, code review, coding agent).
--
-- reconciliation_record.surfaces: the surfaces a ledger row stands for. Classic-PAT rows carry the one surface of their category;
-- App-mode rows (users-1-day) carry the surfaces the person used that day, as labels only: that report prices the person, not
-- the surface.
--
-- unaccounted_usage gains a surface, so a day's residual can be one row per surface and each can be tagged on its own.
-- Rows that exist now were written before the split: pre_surface_split marks them, so a code-review row first written beside an
-- already-tagged day can inherit that tag. New rows are false.
--
-- v_copilot_surface_daily: the same live ledger row per key as v_teammate_usage_daily (migration 0101), grouped by surface.
-- For the GitHub tools its usage_usd sums to v_teammate_usage_daily's. Safe to run again.

ALTER TABLE reconciliation_record ADD COLUMN IF NOT EXISTS surfaces text[];

UPDATE reconciliation_record r
   SET surfaces = CASE
     WHEN jsonb_path_exists(r.raw, 'lax $[*].record') THEN NULLIF(array_remove(ARRAY[
       CASE WHEN jsonb_path_exists(r.raw, 'lax $[*].record ? (@.used_cli == true || @.used_chat == true || @.used_agent == true || @.used_copilot_app == true)') THEN 'interactive' END,
       CASE WHEN jsonb_path_exists(r.raw, 'lax $[*].record ? (@.used_copilot_code_review_active == true || @.used_copilot_code_review_passive == true)') THEN 'code-review' END,
       CASE WHEN jsonb_path_exists(r.raw, 'lax $[*].record ? (@.used_copilot_coding_agent == true || @.used_copilot_cloud_agent == true)') THEN 'coding-agent' END
     ], NULL), '{}')
     WHEN r.category = 'copilot_code_review' THEN ARRAY['code-review']
     WHEN r.category = 'copilot_coding_agent' THEN ARRAY['coding-agent']
     ELSE ARRAY['interactive']
   END
 WHERE r.provider = 'github' AND r.scope = 'teammate' AND r.surfaces IS NULL;

ALTER TABLE unaccounted_usage
  ADD COLUMN IF NOT EXISTS surface text NOT NULL DEFAULT 'interactive',
  ADD COLUMN IF NOT EXISTS surfaces_used text[],
  ADD COLUMN IF NOT EXISTS pre_surface_split boolean NOT NULL DEFAULT true;

ALTER TABLE unaccounted_usage ALTER COLUMN pre_surface_split SET DEFAULT false;

DO $$ BEGIN
  ALTER TABLE unaccounted_usage ADD CONSTRAINT unaccounted_usage_surface_chk
    CHECK (surface IN ('interactive', 'code-review', 'coding-agent'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE unaccounted_usage DROP CONSTRAINT IF EXISTS unaccounted_usage_teammate_day_tool_unique;

CREATE UNIQUE INDEX IF NOT EXISTS unaccounted_usage_teammate_day_tool_surface_unique
  ON unaccounted_usage (teammate_id, day, tool, surface);

-- The 0101 backup is optional (0101 lets an installer drop it once the cutover is stable), so the comment applies only while it exists.
DO $do$ BEGIN
  IF to_regclass('unaccounted_usage_0101_ingest_only_backup') IS NOT NULL THEN
    EXECUTE $c$COMMENT ON TABLE unaccounted_usage_0101_ingest_only_backup IS
  'Rollback evidence for migration 0101''s ingest-only unaccounted_usage sweep (docs/design/usage-completeness-and-provider-governance.md §8.4). The table keeps the column list of its day; since 0242 the live table is keyed by (teammate_id, day, tool, surface), so restore with an explicit column list: INSERT INTO unaccounted_usage (<the backup''s columns>) SELECT <the same columns> FROM unaccounted_usage_0101_ingest_only_backup ON CONFLICT (teammate_id, day, tool, surface) DO NOTHING; Safe to drop once the 0101 cutover is confirmed stable (see the Workstream A rollout runbook, docs/development/).'$c$;
  END IF;
END $do$;

CREATE OR REPLACE VIEW v_copilot_surface_daily
WITH (security_invoker = true) AS
  SELECT
    cur.teammate_id,
    cur.period_date AS day,
    cur.tool,
    cur.surface,
    SUM(cur.actual_usd)::numeric(14, 6) AS usage_usd,
    -- NULL means a classic-PAT row; an App-mode row is never NULL, and an empty array is an App day with no usage flags set, so "App mode" does not depend on there being labels.
    CASE WHEN bool_or(cur.app_mode) THEN array_remove(ARRAY[
      CASE WHEN bool_or(cur.app_mode AND COALESCE('interactive' = ANY(cur.surfaces), false)) THEN 'interactive' END,
      CASE WHEN bool_or(cur.app_mode AND COALESCE('code-review' = ANY(cur.surfaces), false)) THEN 'code-review' END,
      CASE WHEN bool_or(cur.app_mode AND COALESCE('coding-agent' = ANY(cur.surfaces), false)) THEN 'coding-agent' END
    ], NULL) END AS surfaces_used
  FROM (
    SELECT DISTINCT ON (r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id)
      r.teammate_id, r.period_date, r.actual_usd, r.surfaces, jsonb_path_exists(r.raw, 'lax $[*].record') AS app_mode,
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
  'Per-(teammate, day, tool, surface) Copilot usage from the live reconciliation_record row, the same row v_teammate_usage_daily picks, split by surface (interactive = CLI / IDE, code-review, coding-agent). usage_usd sums to v_teammate_usage_daily for the GitHub tools. surfaces_used is NULL for a classic-PAT row (it prices its own surface) and a non-NULL array for an App-mode row, listing the surfaces the telemetry says the person used (possibly empty): labels, never a price split.';
