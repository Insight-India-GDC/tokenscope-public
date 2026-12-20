-- 0244: copilot_repo_spend + copilot_repo_naming_month: where GitHub says Copilot money was spent, by repository.
--
-- The enterprise billing usage report carries a repository name on some Copilot items and none on others. This table keeps the
-- named ones at (enterprise, month, organisation, repository, SKU) grain so a project page can show "By repository" for the
-- repositories bound to it. It is NOT a bill: the same money is already counted on people's days and in copilot_pool_bill, and
-- nothing sums this table into a total, a budget or a chargeback.
--
-- repo_key is the lower-cased "org/repo": the report may give "org/repo" or only "repo" beside the organisation name, and both
-- land on the same key. repo_fingerprint is the SHA-256 hex of "github.com/<repo_key>", the value a project binding
-- (repo_project_map.repo_fingerprint, migration 0246) is matched on; it is NULL when the report gave no owner.
--
-- copilot_repo_naming_month holds the fill rate per (enterprise, month): how many Copilot billing items there were and how many
-- named a repository. One row per pair, replaced whenever the month is re-pulled, like the rows above.
--
-- RLS is not enabled, as on copilot_pool_bill: readers scope explicitly in SQL (the project page by the bound repository, the
-- admin figure behind platform-admin). Safe to run again.
CREATE TABLE IF NOT EXISTS copilot_repo_spend (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  month date NOT NULL,
  provider_enterprise_id uuid NOT NULL REFERENCES provider_enterprise(id),
  organization_name text NOT NULL DEFAULT '',
  repository_name text NOT NULL,
  repo_key text NOT NULL,
  repo_fingerprint text,
  sku text NOT NULL DEFAULT '',
  net_usd numeric(14, 6) NOT NULL DEFAULT 0,
  gross_usd numeric(14, 6) NOT NULL DEFAULT 0,
  item_count integer NOT NULL DEFAULT 0,
  pulled_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS copilot_repo_spend_grain_uidx
  ON copilot_repo_spend (provider_enterprise_id, month, lower(organization_name), repo_key, lower(sku));

CREATE INDEX IF NOT EXISTS copilot_repo_spend_fingerprint_month_idx ON copilot_repo_spend (repo_fingerprint, month);

CREATE TABLE IF NOT EXISTS copilot_repo_naming_month (
  provider_enterprise_id uuid NOT NULL REFERENCES provider_enterprise(id),
  month date NOT NULL,
  items_total integer NOT NULL DEFAULT 0,
  items_named integer NOT NULL DEFAULT 0,
  pulled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_enterprise_id, month),
  CHECK (items_named >= 0 AND items_named <= items_total)
);

COMMENT ON TABLE copilot_repo_spend IS
  'Copilot billing items GitHub named a repository on, per (enterprise, month, org, repo, SKU). Context only: never summed into a total, budget or chargeback.';
COMMENT ON TABLE copilot_repo_naming_month IS
  'Per (enterprise, month): Copilot billing items, and how many of them named a repository (the fill rate).';
