-- 0256: the FinOps area (docs/design/ideas/finops-advisory/SPEC.md F1).
--
-- finops_lever_day: one row per person and settled UTC day, written nightly by the
-- finops-levers worker from the same 28-day window and detectors My usage uses
-- (server/finops/snapshot.ts). project_id NULL is the person's whole spend and carries
-- the KPI inputs; a row per project carries that project's share of each lever. Each
-- lever keeps its own range (levers overlap); combined_* counts every spend row under one
-- lever only. Low is half of high (the cautious end), stored so the rule can change
-- without rewriting history.
CREATE TABLE finops_lever_day (
  day date NOT NULL,
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  project_id uuid REFERENCES project(id) ON DELETE CASCADE,
  spend_usd numeric(14,6) NOT NULL,
  r1_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r1_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  r2_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r2_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  r3_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r3_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  r4_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r4_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  r5_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r5_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  r9_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  r9_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  combined_low_usd numeric(14,6) NOT NULL DEFAULT 0,
  combined_high_usd numeric(14,6) NOT NULL DEFAULT 0,
  practice_levers text[] NOT NULL DEFAULT '{}',
  findings jsonb NOT NULL DEFAULT '[]'::jsonb,
  prompt_tokens bigint,
  cache_read_tokens bigint,
  classified_usd numeric(14,6),
  frontier_usd numeric(14,6),
  active_days integer,
  day_spends_usd numeric(14,6)[],
  anomaly_usd numeric(14,6),
  computed_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX finops_lever_day_key
  ON finops_lever_day (day, teammate_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX finops_lever_day_project_idx ON finops_lever_day (project_id, day) WHERE project_id IS NOT NULL;

REVOKE ALL ON finops_lever_day FROM PUBLIC;
CREATE POLICY finops_lever_day_admin ON finops_lever_day FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');

-- finops_lever_run: one row per settled UTC day the worker finished, so the screens read
-- only a whole day and never one still being written. history holds that day's combined
-- high end for the organisation and for each region, so the history line reads one row a day.
CREATE TABLE finops_lever_run (
  day date PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now(),
  people integer NOT NULL,
  history jsonb NOT NULL
);

REVOKE ALL ON finops_lever_run FROM PUBLIC;
CREATE POLICY finops_lever_run_admin ON finops_lever_run FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');

-- The installer switch: off by default. Off, the FinOps area shows units, projects and
-- groups of five or more people and never a name.
INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric) VALUES
  ('finops.named_people', 'platform', NULL, 0)
ON CONFLICT DO NOTHING;

-- Copilot and Codex models, so model fit and the levers classify their spend. Matched as a
-- substring; the lowest sort_order wins, so a mini or nano build is never read as frontier.
INSERT INTO model_catalog (model_pattern, display_name, family, tier, sort_order) VALUES
  ('-mini',   'Mini models',          'openai', 'lightweight', 45),
  ('-nano',   'Nano models',          'openai', 'lightweight', 46),
  ('flash',   'Gemini Flash',         'gemini', 'workhorse',   55),
  ('gpt-4.1', 'GPT-4.1',              'gpt',    'workhorse',   61),
  ('gpt-6',   'GPT-6',                'gpt',    'frontier',    71),
  ('o3',      'o3',                   'openai', 'frontier',    72),
  ('gemini',  'Gemini Pro and Ultra', 'gemini', 'frontier',    80)
ON CONFLICT (model_pattern) DO NOTHING;
