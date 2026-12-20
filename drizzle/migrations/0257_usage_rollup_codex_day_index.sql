-- 0257: the company AI budget and tier exposure read Codex usage for a year by day.
-- Codex is a small slice of usage_rollup_daily, so a day index alone leaves the planner a whole-table scan; this partial index serves
-- the Codex reads at any volume. Safe to run again.
CREATE INDEX IF NOT EXISTS usage_rollup_daily_codex_day_idx ON usage_rollup_daily (day) WHERE tool = 'codex';
