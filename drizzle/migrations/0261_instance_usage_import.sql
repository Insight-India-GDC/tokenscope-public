-- 0261: one import of a newly set-up instance's earlier usage (issue 1219).
--
-- A device set up late has usage from before setup that Azure Monitor cannot carry (it replaces
-- any event time older than two days). The plugin posts that history straight to
-- POST /api/v1/instances/:id/import. This row is the "once per instance" record: an import is
-- one import_id sent in batches, the last batch marks it complete, and a completed import
-- refuses a second one. Counters are running totals of the batches that landed.
CREATE TABLE IF NOT EXISTS instance_usage_import (
  instance_id uuid PRIMARY KEY REFERENCES instance_attestation(instance_id),
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  import_id uuid NOT NULL,
  window_from timestamptz NOT NULL,
  window_to timestamptz NOT NULL,
  batches integer NOT NULL DEFAULT 0,
  records_received integer NOT NULL DEFAULT 0,
  rows_new integer NOT NULL DEFAULT 0,
  usd numeric(14,6) NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

REVOKE ALL ON instance_usage_import FROM PUBLIC;
DROP POLICY IF EXISTS instance_usage_import_scope ON instance_usage_import;
CREATE POLICY instance_usage_import_scope ON instance_usage_import
  FOR ALL
  USING (
    current_setting('app.user_role', true) IN ('global-finops', 'platform-admin', 'admin')
    OR teammate_id::text = current_setting('app.user_teammate_id', true)
  );

COMMENT ON TABLE instance_usage_import IS
  'Whether an instance has imported its earlier usage (issue 1219): one row per instance, completed_at set by the last batch; a completed import refuses a second.';
