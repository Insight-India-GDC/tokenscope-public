-- 0241: work stretches, use cases and cost per work item (issue 1109).
--
-- Spec: docs/design/ideas/cost-per-feature/SPEC.md. A STRETCH is a part of one session with one
-- activity and, optionally, one work item and use case. It starts when something says "from now on
-- in this session" and ends at the next change. Each request's cost goes to the stretch whose
-- window holds its timestamp: the joiner stamps new rows, and setting a stretch stamps the rows
-- already written from its `from` on (never earlier). This is the usage axis (section A of
-- docs/design/provider-billing-attribution-model.md): it says what kind of work spend went to,
-- never who is billed, so nothing here touches project_id or the ladder.

-- ── 1. The ledger carries the stretch each row fell in ───────────────────────────────────────
-- Nullable, no default: adding them is a catalogue change on every partition, no rewrite.
-- work_source is the stretch's source (person, orchestrator, assistant, detection); NULL means
-- the row fell in no stretch and keeps the session's own activity, as before.
ALTER TABLE attribution_record
  ADD COLUMN work_item text,
  ADD COLUMN use_case text,
  ADD COLUMN work_source text;

-- ── 2. Stretches ─────────────────────────────────────────────────────────────────────────────
-- Stored with the caller's teammate id: placement applies a stretch only to rows of the same
-- session id AND the same teammate, so nobody can move another teammate's spend. It is not
-- checked against attribution_record when it is set, because it often arrives before the
-- session's first telemetry. One that never places anything is dropped after 30 days
-- (server/workers/session-gc.ts).
CREATE TABLE work_stretch (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id       UUID NOT NULL REFERENCES teammate(id),
  claude_session_id TEXT NOT NULL CHECK (char_length(claude_session_id) BETWEEN 1 AND 256),
  activity          TEXT NOT NULL CHECK (char_length(activity) BETWEEN 1 AND 64),
  use_case          TEXT CHECK (use_case IS NULL OR char_length(use_case) BETWEEN 1 AND 64),
  work_item         TEXT CHECK (work_item IS NULL OR char_length(work_item) BETWEEN 1 AND 120),
  source            TEXT NOT NULL CHECK (source IN ('person', 'orchestrator', 'assistant', 'detection')),
  ts_from           TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX work_stretch_session_idx ON work_stretch (claude_session_id, teammate_id, ts_from);
CREATE INDEX work_stretch_item_idx ON work_stretch (work_item, ts_from) WHERE work_item IS NOT NULL;
CREATE INDEX work_stretch_created_idx ON work_stretch (created_at);

-- A work item marked delivered by a call (`delivered: true`, any source). A work item with
-- Release spend counts as delivered without a mark.
CREATE TABLE work_item_delivery (
  teammate_id  UUID NOT NULL REFERENCES teammate(id),
  work_item    TEXT NOT NULL CHECK (char_length(work_item) BETWEEN 1 AND 120),
  source       TEXT NOT NULL CHECK (source IN ('person', 'orchestrator', 'assistant', 'detection')),
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (teammate_id, work_item)
);
CREATE INDEX work_item_delivery_item_idx ON work_item_delivery (work_item);

-- A person's own opt-out of the two automatic sources. ABSENT ROW = both follow the admin switch.
CREATE TABLE work_source_preference (
  teammate_id   UUID PRIMARY KEY REFERENCES teammate(id),
  assistant_off BOOLEAN NOT NULL DEFAULT FALSE,
  detection_off BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── 3. Use cases: a second level under each activity ─────────────────────────────────────────
-- A short fixed standard list (SPEC section 1a); an admin adds region ones under any activity, as
-- with activity labels. Unknown values are refused when a stretch is set, never stored.
CREATE TABLE activity_use_case (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_type_id UUID NOT NULL REFERENCES activity_type(id),
  region_id        UUID REFERENCES region(id),
  label            TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 64),
  is_standard      BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  is_active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX activity_use_case_global_label_unique
  ON activity_use_case (activity_type_id, lower(label)) WHERE region_id IS NULL;
CREATE UNIQUE INDEX activity_use_case_region_label_unique
  ON activity_use_case (activity_type_id, region_id, lower(label)) WHERE region_id IS NOT NULL;

-- The activities the spec names that the standard set lacks. An install that already has one
-- (any spelling) keeps its own row.
INSERT INTO activity_type (region_id, label, is_standard, sort_order, part)
SELECT NULL, v.label, TRUE, v.sort_order, 'build'
  FROM (VALUES ('Design', 15), ('Review', 25), ('Rework', 27), ('Coordination', 80)) AS v(label, sort_order)
 WHERE NOT EXISTS (SELECT 1 FROM activity_type a WHERE a.region_id IS NULL AND lower(a.label) = lower(v.label));
UPDATE activity_type SET part = 'support'
 WHERE region_id IS NULL AND lower(label) = 'coordination' AND part = 'build';

INSERT INTO activity_use_case (activity_type_id, region_id, label, is_standard, sort_order)
SELECT a.id, NULL, v.label, TRUE, v.sort_order
  FROM (VALUES
    ('design', 'ideation and research', 10), ('design', 'spec writing', 20),
    ('design', 'design and mock-ups', 30), ('design', 'planning', 40),
    ('development', 'new feature', 10), ('development', 'bug fix', 20),
    ('development', 'refactor', 30), ('development', 'dependency update', 40),
    ('development', 'writing tests', 50), ('development', 'docs', 60),
    ('review', 'PR review', 10), ('review', 'security review', 20), ('review', 'design check', 30),
    ('rework', 'fixing review findings', 10), ('rework', 'fixing CI', 20),
    ('rework', 'fixing a PO or staging finding', 30),
    ('testing', 'running tests', 10), ('testing', 'staging check', 20), ('testing', 'reproducing a bug', 30),
    ('release', 'deploy', 10), ('release', 'release notes and changelog', 20), ('release', 'publishing', 30),
    ('support and operations', 'incident diagnosis', 10),
    ('support and operations', 'alert or health check', 20),
    ('support and operations', 'infrastructure change', 30),
    ('coordination', 'triage and planning', 10), ('coordination', 'status and journal', 20),
    ('coordination', 'cards and decisions', 30)
  ) AS v(activity, label, sort_order)
  JOIN activity_type a ON a.region_id IS NULL AND lower(a.label) = v.activity
ON CONFLICT DO NOTHING;

-- ── 4. The admin switches for the two automatic sources: off by default (SPEC section 2) ──────
INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric) VALUES
  ('work.assistant_source', 'platform', NULL, 0),
  ('work.detection_source', 'platform', NULL, 0);

-- ── 5. Access: as 0229, policies written, RLS not enabled (drizzle/assert-runtime-rls-safe.ts).
-- The live gates are in the handlers: a stretch, a delivery mark and a preference are written
-- only for the caller's own teammate id; use cases are written by an admin of their region.
REVOKE ALL ON work_stretch FROM PUBLIC;
REVOKE ALL ON work_item_delivery FROM PUBLIC;
REVOKE ALL ON work_source_preference FROM PUBLIC;
REVOKE ALL ON activity_use_case FROM PUBLIC;
CREATE POLICY work_stretch_own ON work_stretch FOR ALL
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));
CREATE POLICY work_item_delivery_own ON work_item_delivery FOR ALL
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));
CREATE POLICY work_source_preference_own ON work_source_preference FOR ALL
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));
CREATE POLICY activity_use_case_read ON activity_use_case FOR SELECT USING (true);
CREATE POLICY activity_use_case_write ON activity_use_case FOR ALL
  USING (current_setting('app.user_role', true) IN ('admin', 'global-finops', 'platform-admin'));

COMMENT ON TABLE work_stretch IS
  'A part of one session with one activity and optionally a work item and use case, from ts_from to the next stretch (issue 1109).';
COMMENT ON TABLE activity_use_case IS
  'Use cases: a second level under each activity. NULL region_id = standard (issue 1109).';

-- ── 6. The usage views carry the three columns ───────────────────────────────────────────────
-- Same definitions as 0202 (v_complete_usage, v_resolved_usage_current) and 0220
-- (v_resolved_usage), with work_item, use_case and work_source appended at the end of each, so
-- every view and reader built on them keeps working. Only arm 1 (otel-emitted) has them; the
-- other arms are NULL: provider day totals have no session to place them in, so they show as
-- "not tied to a work item", never guessed.

CREATE OR REPLACE VIEW v_complete_usage
WITH (security_invoker = true) AS
  WITH
  -- Σ of the write-time children per parent (0123). The writer guarantees
  -- Σ children ≤ parent for cost AND tokens (the descending cap), so the
  -- remainders below are never negative — the GREATEST(0, …) caps are belt
  -- and braces per measure, not load-bearing arithmetic.
  uu_children AS (
    SELECT
      m.unaccounted_usage_id,
      SUM(m.cost_usd)::numeric(14, 6) AS child_usd,
      SUM(m.tokens)::bigint AS child_tokens
    FROM unaccounted_usage_model m
    GROUP BY m.unaccounted_usage_id
  ),
  -- The provider's days that the provider arm carries (0180):
  --   a tool that can never be tagged (as before), or
  --   any tool, for a person who does not break their usage down and has no
  --   rest-of-day row for the key.
  -- NOT MATERIALIZED: both arm-3 branches read it, and a window or person
  -- predicate on the view must reach v_teammate_usage_daily through it.
  provider_days AS NOT MATERIALIZED (
    SELECT vtd.teammate_id, vtd.day, vtd.tool, vtd.usage_usd, vtd.tokens,
           vtd.region_id, vtd.org_unit_id, vtd.cost_owning_unit_id,
           NULL::numeric(20, 4) AS credits
      FROM v_teammate_usage_daily vtd
     WHERE vtd.usage_usd > 0
       AND (
         vtd.tool IN (
          'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
          'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         )
         OR (
           EXISTS (
             SELECT 1 FROM teammate t
              WHERE t.id = vtd.teammate_id
                AND t.signed_in_at IS NULL
                AND t.device_confirmed_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM unaccounted_usage uu
              WHERE uu.teammate_id = vtd.teammate_id
                AND uu.day = vtd.day
                AND uu.tool = vtd.tool
           )
         )
       )
  )
  -- ── Arm 1 (otel-emitted) — 0113's definition verbatim + the new column ─────
  SELECT
    ar.teammate_id, ar.region_id, ar.org_unit_id, ar.cost_owning_unit_id, ar.project_id, ar.tool,
    ar.ts_event, ar.cost_usd, ar.tokens,
    ar.model,
    ar.token_type,
    ar.identity_state,
    'otel-emitted'::text AS usage_provenance,     -- 0101: see shared/usage/provenance.ts
    ar.activity,                                   -- 0113
    NULL::text AS model_gap_reason,                -- 0124: a named model has no gap
    ar.project_basis,                              -- 0200: how the row got its project
    NULL::numeric(20, 4) AS credits,               -- 0202: Microsoft credits (#709)
    ar.work_item, ar.use_case, ar.work_source      -- 0241: the work stretch the row fell in (#1109)
  FROM attribution_record ar
  WHERE NOT EXISTS (
    SELECT 1 FROM session_quarantine sq
     WHERE sq.teammate_id = ar.teammate_id
       AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
       AND sq.resolved_at IS NULL
       AND sq.reason = 'api-uncorroborated'
  )
  AND ar.tool NOT IN (
    'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
    'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
  )
  AND NOT (
    ar.identity_state IS NOT DISTINCT FROM 'provisional'
    AND ar.billing_lane IS DISTINCT FROM 'self-billed'
    AND EXISTS (
      SELECT 1
        FROM teammate st
        JOIN teammate rt
          ON lower(rt.email) = lower(st.email)
         AND NOT rt.provisional
       WHERE st.id = ar.teammate_id
         AND st.provisional
         -- 0180: the provider's day for the real person is in the lane either as
         -- their rest-of-day row (arm 2) or, when they do not break their usage
         -- down, as the provider's day itself (arm 3).
         AND (
           EXISTS (
             SELECT 1 FROM unaccounted_usage rest
              WHERE rest.teammate_id = rt.id
                AND rest.day = (ar.ts_event AT TIME ZONE 'UTC')::date
                AND rest.tool = ar.tool
           )
           OR (rt.signed_in_at IS NULL AND rt.device_confirmed_at IS NULL)
         )
         -- And the provider's day must still be there, by dollars or tokens: a
         -- rest-of-day row kept after its provider day disappeared (a tagged or
         -- dismissed row) stands for nothing, and the sessions are then the only
         -- evidence again. A scalar subquery, asked by key (0179).
         AND (
           SELECT COALESCE(bool_or(vtd.usage_usd > 0 OR COALESCE(vtd.tokens, 0) > 0), false)
             FROM v_teammate_usage_daily vtd
            WHERE vtd.teammate_id = rt.id
              AND vtd.day = (ar.ts_event AT TIME ZONE 'UTC')::date
              AND vtd.tool = ar.tool
         )
    )
  )
  UNION ALL
  -- ── Arm 2a (api-reconciled) — the write-time children (D4) ─────────────────
  -- Children inherit the parent's project_id, so a TAGGED fill day's models
  -- flow to its project. They carry the parent's day/activity/identity; only
  -- model, cost and tokens are their own.
  SELECT
    uu.teammate_id, uu.region_id, uu.org_unit_id, NULL::uuid AS cost_owning_unit_id, uu.project_id, uu.tool,
    (uu.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    m.cost_usd, m.tokens,
    m.model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    uu.activity,
    NULL::text AS model_gap_reason,
    uu.project_basis,
    NULL::numeric(20, 4) AS credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM unaccounted_usage uu
  JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = uu.id
  WHERE (uu.cost_usd > 0 OR COALESCE(uu.credits, 0) > 0)
    AND (uu.tool <> 'm365-copilot' OR public.m365_usage_on())
    AND uu.tool NOT IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
  UNION ALL
  -- ── Arm 2b (api-reconciled) — the reason-typed remainder (D3 step 4) ───────
  -- ONE rule for the with-children shortfall, the no-children case (Σ = 0) and
  -- everything between: emit the remainder row when the COST remainder OR the
  -- TOKEN remainder is positive (0125), each measure GREATEST(0, …)-capped
  -- independently, typed by the parent's stamped reason, else
  -- 'unmodelled-provider-cost'. A cost-exact/token-short parent surfaces as a
  -- $0 row carrying the missing tokens — token conservation does not depend on
  -- the money also falling short.
  SELECT
    uu.teammate_id, uu.region_id, uu.org_unit_id, NULL::uuid AS cost_owning_unit_id, uu.project_id, uu.tool,
    (uu.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    GREATEST(0, uu.cost_usd - COALESCE(c.child_usd, 0))::numeric(14, 6) AS cost_usd,
    GREATEST(0, COALESCE(uu.tokens, 0) - COALESCE(c.child_tokens, 0))::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    uu.activity,
    COALESCE(uu.model_gap_reason, 'unmodelled-provider-cost') AS model_gap_reason,
    uu.project_basis,
    uu.credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM unaccounted_usage uu
  LEFT JOIN uu_children c ON c.unaccounted_usage_id = uu.id
  WHERE (uu.cost_usd > 0 OR COALESCE(uu.credits, 0) > 0)
    AND (uu.tool <> 'm365-copilot' OR public.m365_usage_on())
    AND uu.tool NOT IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
    AND (uu.cost_usd - COALESCE(c.child_usd, 0) > 0
         OR COALESCE(uu.tokens, 0) - COALESCE(c.child_tokens, 0) > 0
         OR COALESCE(uu.credits, 0) > 0)
  UNION ALL
  -- ── Arm 3a (provider-usage) — the observed per-model fan-out (D5) ──────────
  -- The provider's cost rows for the key, by model (provider_usage_fact; model
  -- NOT NULL; across sources). Measure exclusivity (0118 measure_chk) makes the
  -- plain SUMs safe: SUM(cost_usd) sees only cost rows, the FILTERed token sum
  -- only token rows; a github MODEL row (requests only) contributes neither and
  -- is dropped by the usd/tokens gate; github money (model NULL, 0120) never
  -- enters. btrim mirrors the writer (D9).
  -- Guarded: a key whose facts overrun its authoritative total emits NO fan-out
  -- (see arm 3b). Equality is not an overrun: a fully modelled day fans out
  -- completely and emits no NULL-model row.
  -- 0180: read by key through LATERAL (was a pre-aggregation of every fact row).
  SELECT
    pd.teammate_id, pd.region_id, pd.org_unit_id, pd.cost_owning_unit_id, NULL::uuid AS project_id, pd.tool,
    (pd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    fm.usd AS cost_usd, fm.tokens,
    fm.model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable, so no activity axis
    NULL::text AS model_gap_reason,
    NULL::text AS project_basis,
    NULL::numeric(20, 4) AS credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM provider_days pd
  CROSS JOIN LATERAL (
    SELECT fmi.model, fmi.usd, fmi.tokens,
           (SUM(fmi.usd) OVER ())::numeric(14, 6) AS key_usd
      FROM (
        SELECT
          btrim(f.model) AS model,
          COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS usd,
          COALESCE(
            SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
              FILTER (WHERE f.cost_type IS NULL),
            0
          )::bigint AS tokens
        FROM provider_usage_fact f
        WHERE f.teammate_id = pd.teammate_id
          AND f.date = pd.day
          AND f.tool = pd.tool
          AND f.model IS NOT NULL
        GROUP BY btrim(f.model)
      ) fmi
  ) fm
  WHERE fm.key_usd <= pd.usage_usd
    AND (fm.usd > 0 OR fm.tokens > 0)
  UNION ALL
  -- ── Arm 3b (provider-usage) — the remainder / overrun row (D5, r1-H3) ──────
  -- Normal: emitted when the cost remainder OR the token remainder is positive
  -- (0125). Money the provider reports with no model lands here whole (GitHub
  -- sends none by model, so its fan-out is empty).
  -- Overrun: decided on COST alone: the WHOLE day, unfanned,
  -- 'provider-revision-drift'.
  -- Per key, cost adds up to the provider's day and tokens to its tokens, in
  -- every case.
  -- The reason names why there is no model: the day's grain for GitHub's tools,
  -- 'surface-remainder' for the Claude surfaces, and for a taggable tool the
  -- reason the rest-of-day rows use ('unmodelled-provider-cost').
  SELECT
    pd.teammate_id, pd.region_id, pd.org_unit_id, pd.cost_owning_unit_id, NULL::uuid AS project_id, pd.tool,
    (pd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    CASE WHEN fk.fact_usd > pd.usage_usd
         THEN pd.usage_usd
         ELSE GREATEST(0, pd.usage_usd - fk.fact_usd)::numeric(14, 6)
    END AS cost_usd,
    CASE WHEN fk.fact_usd > pd.usage_usd
         THEN COALESCE(pd.tokens, 0)::bigint
         ELSE GREATEST(0, COALESCE(pd.tokens, 0) - fk.fact_tokens)::bigint
    END AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable, so no activity axis
    CASE WHEN fk.fact_usd > pd.usage_usd THEN 'provider-revision-drift'
         WHEN pd.tool IN ('copilot-agent', 'copilot-cli', 'm365-copilot') THEN 'provider-day-grain'
         WHEN pd.tool IN (
           'claude-ai', 'claude-cowork', 'claude-office',
           'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         ) THEN 'surface-remainder'
         ELSE 'unmodelled-provider-cost'
    END AS model_gap_reason,
    NULL::text AS project_basis,
    pd.credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM provider_days pd
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS fact_usd,
      COALESCE(
        SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
          FILTER (WHERE f.cost_type IS NULL),
        0
      )::bigint AS fact_tokens
    FROM provider_usage_fact f
    WHERE f.teammate_id = pd.teammate_id
      AND f.date = pd.day
      AND f.tool = pd.tool
      AND f.model IS NOT NULL
  ) fk
  WHERE fk.fact_usd > pd.usage_usd
     OR pd.usage_usd - fk.fact_usd > 0
     OR COALESCE(pd.tokens, 0) - fk.fact_tokens > 0
  UNION ALL
  -- ── Arm 3c (provider-usage) — Microsoft 365 Copilot person-days (0202, #709) ─
  -- One row per person and UTC day, from Microsoft's own lane (m365_person_day;
  -- never v_teammate_usage_daily, whose finance and Copilot-bill readers must not
  -- see credits). Counted once by key (performance.md P1): the day is here until
  -- the person has a rest-of-day row for it, whoever they are. Dollars are the
  -- admin's price for the day's month (m365_credit_usd); an unpriced month
  -- carries its credits and $0, and the readers say "not priced". Absent while
  -- the m365-copilot switch is off.
  -- Its own arm, not a provider_days branch: Microsoft has no provider_usage_fact
  -- rows, so arm 3a would emit nothing and arm 3b the whole day with no tokens
  -- and 'provider-day-grain', which is what this arm emits, without probing
  -- every provider_usage_fact partition once per person-day (the volume gate
  -- timed the rebuild out on those probes).
  SELECT
    pdm.teammate_id, pdm.region_id, pdm.org_unit_id, pdm.cost_owning_unit_id, NULL::uuid AS project_id,
    'm365-copilot'::text AS tool,
    (pdm.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    COALESCE(round(pdm.credits * public.m365_credit_usd(pdm.day), 6), 0)::numeric(14, 6) AS cost_usd,
    0::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,
    'provider-day-grain'::text AS model_gap_reason,
    NULL::text AS project_basis,
    pdm.credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM m365_person_day pdm
  WHERE public.m365_usage_on()
    AND pdm.credits > 0
    AND NOT EXISTS (
      SELECT 1 FROM unaccounted_usage uu
       WHERE uu.teammate_id = pdm.teammate_id
         AND uu.day = pdm.day
         AND uu.tool = 'm365-copilot'
    )
  UNION ALL
  -- ── Arm 4 (api-reconciled) — Microsoft sessions (0202, #709) ───────────────
  -- A Microsoft 365 Copilot session over the ask dial, kept for a person who
  -- breaks their usage down. It plays the part a Claude session plays: the
  -- person tags it, and the day's rest-of-day row (arm 2b) is the day less its
  -- kept sessions, so the two add back to Microsoft's day. A day whose sessions
  -- overran it keeps no session here (m365_detail_fetch.overrun): its rest-of-
  -- day row is the whole day, and the tags stay stored for when it no longer
  -- overruns. Absent while the switch is off.
  SELECT
    s.teammate_id, pdm.region_id, pdm.org_unit_id, pdm.cost_owning_unit_id, s.project_id, 'm365-copilot'::text AS tool,
    COALESCE(s.first_at, (s.day::timestamp AT TIME ZONE 'UTC')) AS ts_event,
    COALESCE(round(s.credits * public.m365_credit_usd(s.day), 6), 0)::numeric(14, 6) AS cost_usd,
    0::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    s.activity,
    'provider-day-grain'::text AS model_gap_reason,
    s.project_basis,
    s.credits,
    NULL::text AS work_item, NULL::text AS use_case, NULL::text AS work_source
  FROM m365_session s
  JOIN m365_person_day pdm ON pdm.teammate_id = s.teammate_id AND pdm.day = s.day
  WHERE public.m365_usage_on()
    AND s.credits > 0
    AND NOT EXISTS (
      SELECT 1 FROM m365_detail_fetch f
       WHERE f.teammate_id = s.teammate_id AND f.day = s.day AND f.overrun
    );


CREATE OR REPLACE VIEW v_resolved_usage WITH (security_invoker = true) AS
SELECT u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id,
       sh.project_id,
       u.tool, u.ts_event,
       sh.cost_usd,
       sh.tokens,
       u.model, u.token_type, u.identity_state, u.usage_provenance,
       -- An assignment's kind of work fills only rows that carry none (3a rule 4).
       COALESCE(u.activity, sh.activity) AS activity,
       u.model_gap_reason,
       sh.basis,
       sh.assignment_id,
       sh.pct AS share_pct,
       sh.rn::int AS share_rank,
       -- The row's project BEFORE the ladder: what the row itself carries. A
       -- filter on project_id above is on a value worked out per row, which no
       -- index can answer; a read that asks for some projects also filters on
       -- this column and the person (server/usage/ladder.ts, laneOnProjectsSql),
       -- and those two reach the indexes of the tables underneath.
       u.project_id AS own_project_id,
       -- 0202 (#709): Microsoft credits, split like the money.
       sh.credits,
       -- 0241: the work stretch the row fell in (#1109); a share keeps its source row's.
       u.work_item, u.use_case, u.work_source
  FROM (
    SELECT v.*, (v.ts_event AT TIME ZONE 'UTC')::date AS day
      FROM v_complete_usage v
     WHERE v.identity_state IS DISTINCT FROM 'provisional'
  ) u
  LEFT JOIN LATERAL (
    SELECT ef.shares
      FROM usage_effective ef
     WHERE u.project_id IS NULL
       AND u.project_basis IS DISTINCT FROM 'person-none'
       AND ef.teammate_id = u.teammate_id
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = u.teammate_id AND own.tool = u.tool)
                          THEN u.tool ELSE '*' END
       AND ef.period @> u.day
     LIMIT 1
  ) e ON true
  CROSS JOIN LATERAL (
    -- Single share: the row itself. No window, no jsonb.
    SELECT u.project_id AS project_id, 100::numeric AS pct,
           (CASE WHEN u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' THEN 'none'
                 WHEN u.project_id IS NOT NULL AND u.project_basis IS NULL THEN 'before-basis'
                 ELSE 'own-tag' END)::text AS basis,
           NULL::uuid AS assignment_id,
           NULL::text AS activity,
           1::bigint AS rn,
           u.cost_usd::numeric(14, 6) AS cost_usd,
           u.tokens::bigint AS tokens,
           u.credits::numeric(20, 4) AS credits
     WHERE NOT (u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' AND e.shares IS NOT NULL)
    UNION ALL
    -- Per source row (the window runs inside the lateral, so over this row's
    -- shares only): the largest share takes the row less the others.
    SELECT p.project_id, p.pct, p.basis, p.assignment_id, p.activity, p.rn,
           CASE WHEN p.rn = 1 THEN u.cost_usd - (SUM(p.part_usd) OVER () - p.part_usd)
                ELSE p.part_usd END::numeric(14, 6) AS cost_usd,
           CASE WHEN u.tokens IS NULL THEN NULL
                WHEN p.rn = 1 THEN u.tokens - (SUM(p.part_tokens) OVER () - p.part_tokens)
                ELSE p.part_tokens END::bigint AS tokens,
           CASE WHEN u.credits IS NULL THEN NULL
                WHEN p.rn = 1 THEN u.credits - (SUM(p.part_credits) OVER () - p.part_credits)
                ELSE p.part_credits END::numeric(20, 4) AS credits
      FROM (
        SELECT q.*,
               row_number() OVER (ORDER BY q.pct DESC, q.project_id NULLS LAST, q.basis, q.assignment_id) AS rn,
               -- Cut, never rounded up: three quarter shares of $0.000002
               -- rounded would leave the largest share below zero.
               trunc((u.cost_usd * q.pct / 100)::numeric, 6)::numeric(14, 6) AS part_usd,
               floor(COALESCE(u.tokens, 0) * q.pct / 100)::bigint AS part_tokens,
               trunc((COALESCE(u.credits, 0) * q.pct / 100)::numeric, 4)::numeric(20, 4) AS part_credits
          FROM (
            -- The effective row's shares, each ending with its project.
            SELECT CASE WHEN x.ended THEN NULL ELSE (s->>'p')::uuid END AS project_id,
                   (s->>'pct')::numeric AS pct,
                   CASE WHEN x.ended THEN 'none' ELSE s->>'b' END AS basis,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN (s->>'src')::uuid END AS assignment_id,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN s->>'act' END AS activity
              FROM jsonb_array_elements(e.shares) s
              LEFT JOIN project pr ON pr.id = (s->>'p')::uuid
             CROSS JOIN LATERAL (
               SELECT COALESCE(u.day > (pr.end_date AT TIME ZONE 'UTC')::date, false) AS ended
             ) x
            UNION ALL
            -- What the shares leave (a split partly frozen, or a share dropped).
            SELECT NULL::uuid, 100 - t.total, 'none', NULL::uuid, NULL::text
              FROM (SELECT SUM((s->>'pct')::numeric) AS total FROM jsonb_array_elements(e.shares) s) t
             WHERE t.total < 100
          ) q
      ) p
     WHERE u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' AND e.shares IS NOT NULL
  ) sh;


CREATE OR REPLACE VIEW v_resolved_usage_current WITH (security_invoker = true) AS
SELECT u.teammate_id,
       CASE WHEN t.id IS NULL THEN u.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN u.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NOT NULL AND u.usage_provenance = 'provider-usage'
            THEN c.cost_owning_unit_id ELSE u.cost_owning_unit_id END AS cost_owning_unit_id,
       u.project_id, u.tool, u.ts_event, u.cost_usd, u.tokens, u.model, u.token_type,
       u.identity_state, u.usage_provenance, u.activity, u.model_gap_reason,
       u.basis, u.assignment_id, u.share_pct, u.share_rank, u.own_project_id,
       u.credits, u.work_item, u.use_case, u.work_source
  FROM v_resolved_usage u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

