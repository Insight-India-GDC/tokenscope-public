-- 0247: auto-classification (issue 1119, docs/design/ideas/less-tagging/SPEC.md).
--
-- 1. Where a session ran: session_instance_report gains the repo fingerprint (SHA-256 hex of lower-cased host/owner/name, the
--    same value as repo_project_map.repo_fingerprint) and the launch claim (the code hash of TOKENSCOPE_PROJECT). The read joiner
--    places by them after the person's tag and .tokenscope: binding, then launch. Never a repo name or path.
-- 2. A binding can be made from Home, where only the fingerprint is known: repo_full_name may be NULL until someone binds the
--    repository by name from a plugin.
-- 3. Three new ways a row gets its project: repo-binding, launch, default-project.
-- 4. A person's default Copilot project, for provider days with no repo.
-- 5. The organisation's own classification rules: exact, prefix or glob only (the server refuses anything else), at most 200.
-- 6. Detection stretches the server refused as later than the 24-hour window, counted per UTC day and tool for the health view.
-- 7. On by default: a new install has detection on now; an existing one is set to "on from <upgrade + 7 days>" unless its
--    admin had already switched it on. work.detection_on_from is epoch seconds, 0 for "no date".
-- Safe to run again.

-- ── 1. Where a session ran ────────────────────────────────────────────────────────────────────
ALTER TABLE session_instance_report ADD COLUMN IF NOT EXISTS repo_fingerprint text;
ALTER TABLE session_instance_report ADD COLUMN IF NOT EXISTS launch_code_hash text;
DO $$ BEGIN
  ALTER TABLE session_instance_report ADD CONSTRAINT session_instance_report_repo_fp_chk
    CHECK (repo_fingerprint IS NULL OR repo_fingerprint ~ '^[0-9a-f]{64}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS session_instance_report_repo_idx
  ON session_instance_report (repo_fingerprint) WHERE repo_fingerprint IS NOT NULL;

ALTER TABLE work_stretch ADD COLUMN IF NOT EXISTS repo_fingerprint text;
DO $$ BEGIN
  ALTER TABLE work_stretch ADD CONSTRAINT work_stretch_repo_fp_chk
    CHECK (repo_fingerprint IS NULL OR repo_fingerprint ~ '^[0-9a-f]{64}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 2. A binding made from Home has no name yet ──────────────────────────────────────────────
ALTER TABLE repo_project_map ALTER COLUMN repo_full_name DROP NOT NULL;

-- ── 3. Three new bases ────────────────────────────────────────────────────────────────────────
ALTER TABLE attribution_record DROP CONSTRAINT IF EXISTS attribution_record_project_basis_chk;
ALTER TABLE attribution_record ADD CONSTRAINT attribution_record_project_basis_chk
  CHECK (project_basis IN ('person-tag', 'repo-claim', 'session-fallback', 'person-none', 'dropped-by-gate',
                           'repo-binding', 'launch', 'default-project')) NOT VALID;
ALTER TABLE unaccounted_usage DROP CONSTRAINT IF EXISTS unaccounted_usage_project_basis_chk;
ALTER TABLE unaccounted_usage ADD CONSTRAINT unaccounted_usage_project_basis_chk
  CHECK (project_basis IN ('person-tag', 'repo-claim', 'session-fallback', 'person-none', 'dropped-by-gate',
                           'repo-binding', 'launch', 'default-project')) NOT VALID;

-- ── 4. A person's default Copilot project ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS copilot_default_project (
  teammate_id uuid PRIMARY KEY REFERENCES teammate(id),
  project_id  uuid NOT NULL REFERENCES project(id),
  set_at      timestamptz NOT NULL DEFAULT now()
);

-- ── 5. The organisation's own rules ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS classification_rule (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field       text NOT NULL CHECK (field IN ('tool', 'command', 'path', 'branch', 'commit')),
  match_type  text NOT NULL CHECK (match_type IN ('exact', 'prefix', 'glob')),
  pattern     text NOT NULL CHECK (length(pattern) BETWEEN 1 AND 200),
  activity    text NOT NULL CHECK (length(activity) BETWEEN 1 AND 64),
  use_case    text CHECK (use_case IS NULL OR length(use_case) BETWEEN 1 AND 64),
  sort_order  integer NOT NULL,
  created_by  uuid REFERENCES teammate(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS classification_rule_order_idx ON classification_rule (sort_order, created_at);

-- ── 6. Stretches refused as too late ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS classification_late_drop (
  day   date NOT NULL,
  tool  text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool)
);

-- ── 6b. Detection can say "unclassified from here" ────────────────────────────────────────────
-- A step that matches no rule ends the stretch before it with no activity, never a guess; only
-- detection may do that.
ALTER TABLE work_stretch ALTER COLUMN activity DROP NOT NULL;
DO $$ BEGIN
  ALTER TABLE work_stretch ADD CONSTRAINT work_stretch_activity_named
    CHECK (activity IS NOT NULL OR (source = 'detection' AND use_case IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 7. On by default ──────────────────────────────────────────────────────────────────────────
-- The switch is turned on only in the statement that first writes the date, so a second run never
-- undoes an admin who switched it off since.
WITH ins AS (
  INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric)
  SELECT 'work.detection_on_from', 'platform', NULL,
         CASE WHEN EXISTS (SELECT 1 FROM teammate)
               AND COALESCE((SELECT value_numeric FROM governance_setting
                              WHERE key = 'work.detection_source' AND scope_type = 'platform' AND scope_id IS NULL
                              ORDER BY updated_at DESC LIMIT 1), 0) = 0
              THEN floor(extract(epoch FROM now() + interval '7 days'))
              ELSE 0 END
   WHERE NOT EXISTS (SELECT 1 FROM governance_setting WHERE key = 'work.detection_on_from')
  RETURNING id
)
UPDATE governance_setting SET value_numeric = 1, updated_at = now()
 WHERE key = 'work.detection_source' AND scope_type = 'platform' AND scope_id IS NULL
   AND EXISTS (SELECT 1 FROM ins);

-- ── 8. Access: as 0241, policies written, RLS not enabled; the live gates are in the handlers ─
REVOKE ALL ON copilot_default_project FROM PUBLIC;
REVOKE ALL ON classification_rule FROM PUBLIC;
REVOKE ALL ON classification_late_drop FROM PUBLIC;
DO $$ BEGIN
  CREATE POLICY copilot_default_project_own ON copilot_default_project FOR ALL
    USING (teammate_id::text = current_setting('app.user_teammate_id', true));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
