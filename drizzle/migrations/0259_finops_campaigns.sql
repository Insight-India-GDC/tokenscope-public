-- 0259: FinOps campaigns (docs/design/ideas/finops-advisory/SPEC.md F2).
--
-- finops_campaign: one lever pushed at one audience from a start day, with a target on one
-- measure by checkpoint day 30, 60 or 90 and a decision day at least 30 days after the start.
-- The audience is the organisation (no column) or exactly one region, Business Unit, project or
-- reporting line (the manager's directory object id). Membership is read at each refresh from
-- current placement, so no member list is stored. A campaign is archived, never deleted, so a
-- checkpoint it reached can always be read again; archived_at and archived_by go together.
CREATE TABLE finops_campaign (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  ask text NOT NULL CHECK (char_length(ask) BETWEEN 1 AND 280),
  owner_teammate_id uuid NOT NULL REFERENCES teammate(id),
  lever text NOT NULL CHECK (lever IN ('R1', 'R2', 'R3', 'R4', 'R5', 'R9')),
  measure text NOT NULL CHECK (measure IN (
    'frontier-share', 'subagent-frontier-share', 'cache-reuse', 'output-share', 'cost-per-active-day')),
  target_value numeric(14,6) NOT NULL CHECK (target_value >= 0),
  target_day smallint NOT NULL CHECK (target_day IN (30, 60, 90)),
  start_day date NOT NULL,
  decision_day date NOT NULL,
  audience_kind text NOT NULL CHECK (audience_kind IN ('organisation', 'region', 'unit', 'project', 'group')),
  audience_region_id uuid REFERENCES region(id),
  audience_unit_id uuid REFERENCES org_unit(id),
  audience_project_id uuid REFERENCES project(id),
  audience_group_oid text CHECK (char_length(audience_group_oid) BETWEEN 1 AND 128),
  archived_at timestamptz,
  archived_by uuid REFERENCES teammate(id),
  created_by uuid NOT NULL REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finops_campaign_decision_after_start CHECK (decision_day >= start_day + 30),
  CONSTRAINT finops_campaign_one_audience CHECK (
    num_nonnulls(audience_region_id, audience_unit_id, audience_project_id, audience_group_oid)
      = CASE WHEN audience_kind = 'organisation' THEN 0 ELSE 1 END),
  CONSTRAINT finops_campaign_audience_column CHECK (
    (audience_kind = 'region') = (audience_region_id IS NOT NULL)
    AND (audience_kind = 'unit') = (audience_unit_id IS NOT NULL)
    AND (audience_kind = 'project') = (audience_project_id IS NOT NULL)
    AND (audience_kind = 'group') = (audience_group_oid IS NOT NULL)),
  CONSTRAINT finops_campaign_archived_pair CHECK ((archived_at IS NULL) = (archived_by IS NULL))
);

REVOKE ALL ON finops_campaign FROM PUBLIC;
CREATE POLICY finops_campaign_admin ON finops_campaign FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');

-- finops_campaign_result: the last computed result of a campaign (shared/finops/campaigns.ts
-- CampaignResult), written when the campaign is created or edited and refreshed by the
-- finops-levers worker. A derived cache: recomputable from usage, so it is not audited.
CREATE TABLE finops_campaign_result (
  campaign_id uuid PRIMARY KEY REFERENCES finops_campaign(id) ON DELETE CASCADE,
  computed_through date NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  body jsonb NOT NULL
);

REVOKE ALL ON finops_campaign_result FROM PUBLIC;
CREATE POLICY finops_campaign_result_admin ON finops_campaign_result FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');

-- finops_annotation: a dated note on the campaign charts (a release, a holiday, a model price
-- change). campaign_id NULL puts it on every campaign whose chart holds the day. Notes may be
-- removed (audited); they are not results.
CREATE TABLE finops_annotation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day date NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  note text CHECK (char_length(note) BETWEEN 1 AND 280),
  campaign_id uuid REFERENCES finops_campaign(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES teammate(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX finops_annotation_day_idx ON finops_annotation (day);

REVOKE ALL ON finops_annotation FROM PUBLIC;
CREATE POLICY finops_annotation_admin ON finops_annotation FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');
