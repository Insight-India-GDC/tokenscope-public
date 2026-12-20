-- 0243: the Copilot coding agent can be tagged.
--
-- 1. v_complete_usage is migration 0241's definition with 'copilot-agent' taken out of the ingest-only lists: arm 1 and arms 2a/2b
--    no longer exclude it (a tagged or untagged rest-of-day row for the agent now counts in arm 2), and arm 3's unconditional
--    include list loses it. Arm 3 still carries a coding-agent day that has no rest-of-day row, for any person, so a day nobody
--    has a row for (a person who has never signed in, a closed month, a month the reconciliation has not reached) is counted
--    exactly once, as before, and moves to arm 2 the moment its row is written. Arm 3b's model_gap_reason is unchanged.
--    v_resolved_usage and v_resolved_usage_current are not touched.
--
-- 2. Open months only: the coding agent's days of every month that has no closed reporting_snapshot, above the provider archive
--    floor, for people who break their usage down, become unaccounted_usage rows with surface 'coding-agent'. Closed months and
--    earlier history get no row and stay in arm 3 exactly as they were, so no old backlog lands in a person's worklist.
--
-- Safe to run again: CREATE OR REPLACE, and the insert does nothing on a key that has a row.

ALTER TABLE unaccounted_usage DROP CONSTRAINT IF EXISTS unaccounted_usage_coding_agent_surface_chk;
UPDATE unaccounted_usage SET surface = 'coding-agent' WHERE tool = 'copilot-agent' AND surface <> 'coding-agent';
ALTER TABLE unaccounted_usage
  ADD CONSTRAINT unaccounted_usage_coding_agent_surface_chk CHECK (tool <> 'copilot-agent' OR surface = 'coding-agent');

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
          'claude-ai', 'claude-cowork', 'claude-office',
          'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         )
         OR (
           (vtd.tool = 'copilot-agent' OR EXISTS (
             SELECT 1 FROM teammate t
              WHERE t.id = vtd.teammate_id
                AND t.signed_in_at IS NULL
                AND t.device_confirmed_at IS NULL
           ))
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
    'claude-ai', 'claude-cowork', 'claude-office',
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
      'claude-ai', 'claude-cowork', 'claude-office',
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
      'claude-ai', 'claude-cowork', 'claude-office',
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

WITH written AS (
  INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, surfaces_used, cost_usd, tokens, source, computed_at)
  SELECT c.teammate_id, t.region_id, t.org_unit_id, c.day, c.tool, c.surface, c.surfaces_used, c.usage_usd, 0, 'api-reconciled', now()
    FROM v_copilot_surface_daily c
    JOIN teammate t ON t.id = c.teammate_id
   WHERE c.tool = 'copilot-agent'
     AND c.usage_usd > 0
     AND (t.signed_in_at IS NOT NULL OR t.device_confirmed_at IS NOT NULL)
     AND c.day >= COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)
     AND NOT EXISTS (
       SELECT 1 FROM reporting_snapshot rs
        WHERE rs.period_month = date_trunc('month', c.day)::date AND rs.closed_at IS NOT NULL
     )
  ON CONFLICT DO NOTHING
  RETURNING teammate_id
)
INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
SELECT DISTINCT teammate_id, statement_timestamp() FROM written
ON CONFLICT (teammate_id) DO UPDATE
  SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp());
