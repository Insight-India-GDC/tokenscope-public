import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  PROVIDER_DAY_TOKEN_LANES,
  type ProviderDayDetail,
  type ProviderDayLaneSpend,
  type ProviderDayModelSpend,
} from '#shared/schemas/provider-day'
import { m365RowBuiltSql, m365RowVisibleSql } from '../m365/people'
import { providerRetentionMonths } from './provider-retention'
import { providerDetailNote } from '../../shared/reports/provider-detail-floor'
import { COPILOT_CLI_TOOL } from '../../shared/usage/github-surface'
import type { CopilotSurface } from '../../shared/usage/copilot-surface'
import { surfaceOf } from './untagged-worklist'
import { allocateCents } from '../../shared/usage/allocate-cents'
import { COPILOT_BILLING_COST_TYPE_PREFIX } from '../workers/copilot-model-money'
import { COPILOT_CREDITS_COST_TYPE } from '../workers/provider-transform-github'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface ModelGroup {
  model: string | null
  cost_usd: string | null
  tokens: string | null
  requests: string | null
  github_money: boolean
}

interface DetailRow extends Record<string, unknown> {
  id: string
  day: string
  tool: string
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  project_basis: string | null
  activity: string | null
  dismissed: boolean
  unallocated_cost_usd: string
  unallocated_tokens: string
  unallocated_credits: string | null
  provider_cost_usd: string | null
  tokens: string
  requests: string
  web_search_requests: string | null
  fact_rows: string
  source_count: string
  input_tokens: string
  output_tokens: string
  cache_read_tokens: string
  cache_creation_tokens: string
  by_model: ModelGroup[] | null
  archive_floor: string | null
  surface: CopilotSurface
  surfaces_used: CopilotSurface[] | null
  surface_cost_usd: string | null
  surface_billed: boolean
}

const usd = (v: string | number): string => Number(v).toFixed(2)

// why(security): ownership is the WHERE clause, not a post-filter: another teammate's record yields no row and the caller 404s
export async function fetchProviderDayDetail(
  tx: Tx,
  teammateId: string,
  recordId: string,
  opts: { gate?: 'visible' | 'built' } = {},
): Promise<ProviderDayDetail | null> {
  const gate = opts.gate === 'built' ? m365RowBuiltSql : m365RowVisibleSql
  const rows = await tx.execute<DetailRow>(sql`
    WITH fill AS (
      SELECT u.id, u.teammate_id, u.day, u.tool, u.cost_usd, u.tokens, u.credits, u.surface, u.surfaces_used,
             u.project_id, u.project_basis, u.activity, u.dismissed_at,
             p.code AS project_code, p.display_name AS project_display_name
        FROM unaccounted_usage u
        LEFT JOIN project p ON p.id = u.project_id
       WHERE u.id = ${recordId}::uuid
         AND u.teammate_id = ${teammateId}::uuid
         AND ${gate(sql`u.tool`)}
    ),
    -- why(provider): GitHub billing prices each model per surface, so a surface's panel reads its own billed rows and the costless rows of those models, never another surface's.
    billed AS (
      SELECT DISTINCT b.model
        FROM fill
        JOIN provider_usage_fact b ON b.teammate_id = fill.teammate_id AND b.date = fill.day AND b.tool = fill.tool
       WHERE b.provider = 'github' AND b.cost_type = ${COPILOT_BILLING_COST_TYPE_PREFIX} || fill.surface
    ),
    facts AS (
      SELECT f.source, f.provider, f.model, f.cost_usd,
             f.input_tokens, f.output_tokens, f.cache_read_tokens,
             f.cache_creation_tokens, f.requests, f.web_search_requests
        FROM provider_usage_fact f
        JOIN fill ON f.teammate_id = fill.teammate_id
                 AND f.date       = fill.day
                 AND f.tool       = fill.tool
       WHERE f.provider <> 'github'
          -- why(provider): a surface GitHub billing priced reads only its own billed rows; the day-grain row is the money of a surface billing did not price, so it never joins them.
          OR (f.cost_type = ${COPILOT_CREDITS_COST_TYPE} AND NOT EXISTS (SELECT 1 FROM billed))
          OR f.cost_type = ${COPILOT_BILLING_COST_TYPE_PREFIX} || fill.surface
          OR (f.cost_type IS NULL
              AND (f.context_window = fill.surface
                   OR (f.context_window IS NULL
                       AND (f.model IS NULL OR NOT EXISTS (SELECT 1 FROM billed) OR f.model IN (SELECT model FROM billed)))))
    ),
    by_model AS (
      SELECT
        model,
        SUM(cost_usd)                                       AS cost_usd,
        SUM(CASE WHEN num_nonnulls(input_tokens, output_tokens,
                                   cache_read_tokens, cache_creation_tokens) = 0
                 THEN NULL
                 ELSE COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                    + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)
            END)::bigint                                    AS tokens,
        SUM(requests)::bigint                               AS requests,
        COALESCE(bool_or(provider = 'github' AND cost_usd IS NOT NULL), FALSE)
                                                            AS github_money
        FROM facts
       GROUP BY model
    ),
    totals AS (
      SELECT
        SUM(cost_usd)                                       AS provider_cost_usd,
        COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                   + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)), 0)::bigint
                                                            AS tokens,
        COALESCE(SUM(COALESCE(requests, 0)), 0)::bigint     AS requests,
        SUM(web_search_requests)::bigint                    AS web_search_requests,
        COUNT(*)::bigint                                    AS fact_rows,
        COUNT(DISTINCT source)::bigint                      AS source_count,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0)::bigint AS input_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0)::bigint AS output_tokens,
        COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0)::bigint AS cache_read_tokens,
        COALESCE(SUM(COALESCE(cache_creation_tokens, 0)), 0)::bigint AS cache_creation_tokens
        FROM facts
    )
    SELECT
      fill.id::text                                         AS id,
      fill.day::text                                        AS day,
      fill.tool                                             AS tool,
      fill.project_id::text                                 AS project_id,
      fill.project_code                                     AS project_code,
      fill.project_display_name                             AS project_display_name,
      fill.project_basis                                    AS project_basis,
      fill.activity                                         AS activity,
      (fill.dismissed_at IS NOT NULL)                       AS dismissed,
      fill.cost_usd::text                                   AS unallocated_cost_usd,
      fill.tokens::text                                     AS unallocated_tokens,
      CASE WHEN fill.tool = 'codex' THEN fill.credits::text END AS unallocated_credits,
      fill.surface                                          AS surface,
      fill.surfaces_used                                    AS surfaces_used,
      (SELECT SUM(v.usage_usd)::text FROM v_copilot_surface_daily v
        WHERE v.teammate_id = fill.teammate_id AND v.day = fill.day
          AND v.tool = fill.tool AND v.surface = fill.surface)  AS surface_cost_usd,
      EXISTS (SELECT 1 FROM billed)                         AS surface_billed,
      (SELECT archived_through::text FROM provider_usage_archive_state WHERE id = 'singleton') AS archive_floor,
      t.provider_cost_usd::text                             AS provider_cost_usd,
      t.tokens::text                                        AS tokens,
      t.requests::text                                      AS requests,
      t.web_search_requests::text                           AS web_search_requests,
      t.fact_rows::text                                     AS fact_rows,
      t.source_count::text                                  AS source_count,
      t.input_tokens::text                                  AS input_tokens,
      t.output_tokens::text                                 AS output_tokens,
      t.cache_read_tokens::text                             AS cache_read_tokens,
      t.cache_creation_tokens::text                         AS cache_creation_tokens,
      (
        SELECT COALESCE(
          json_agg(json_build_object(
            'model',        m.model,
            'cost_usd',     m.cost_usd::text,
            'tokens',       m.tokens::text,
            'requests',     m.requests::text,
            'github_money', m.github_money
          ) ORDER BY m.cost_usd DESC NULLS LAST, m.tokens DESC, m.model NULLS LAST),
          '[]'::json)
          FROM by_model m
      )                                                     AS by_model
      FROM fill
      CROSS JOIN totals t
  `)

  const row = [...rows][0]
  if (!row) return null

  if (row.tool === 'codex') {
    return {
      ...header(row),
      ...(row.unallocated_credits === null ? {} : { unallocated_credits: row.unallocated_credits }),
      provider_cost_usd: null,
      tokens: Number(row.unallocated_tokens),
      requests: 0,
      web_search_requests: null,
      source_count: 1,
      detail_state: 'observed',
      by_model: [],
      by_token_type: [],
    }
  }

  const factRows = Number(row.fact_rows)
  const unallocated = usd(row.unallocated_cost_usd)

  // why(provider): a day GitHub billing did not price per model has money per tool and day only, so a surface row takes its provider amount from the surface view and names the day grain.
  const surfaceCost = row.tool === COPILOT_CLI_TOOL ? row.surface_cost_usd : null
  if (surfaceCost !== null && row.surface !== 'interactive' && !row.surface_billed) {
    return {
      ...header(row),
      provider_cost_usd: usd(surfaceCost),
      tokens: 0,
      requests: 0,
      web_search_requests: null,
      source_count: Number(row.source_count),
      detail_state: 'observed',
      by_model: [
        { model: null, cost_usd: usd(surfaceCost), tokens: null, requests: null, null_model_reason: 'provider-reports-day-grain' },
      ],
      by_token_type: [],
    }
  }

  if (factRows === 0) {
    // why(invariant): the floor comes back in the statement that read the facts, so an empty day is judged retired by the floor those rows were read under.
    const floor = row.archive_floor
    if (floor !== null && row.day < floor) {
      return {
        ...header(row),
        provider_cost_usd: null,
        tokens: 0,
        requests: 0,
        web_search_requests: null,
        source_count: 0,
        detail_state: 'retired',
        detail_note: providerDetailNote(providerRetentionMonths()),
        by_model: [
          {
            model: null,
            cost_usd: unallocated,
            tokens: Number(row.unallocated_tokens),
            requests: null,
            null_model_reason: 'retired',
          },
        ],
        by_token_type: [],
      }
    }
    return {
      ...header(row),
      provider_cost_usd: null,
      tokens: 0,
      requests: 0,
      web_search_requests: null,
      source_count: 0,
      detail_state: 'awaiting-provider-detail',
      by_model: [
        {
          model: null,
          cost_usd: unallocated,
          tokens: Number(row.unallocated_tokens),
          requests: null,
          null_model_reason: 'awaiting-provider-detail',
        },
      ],
      by_token_type: [],
    }
  }

  const costOf = (g: ModelGroup): number | null =>
    surfaceCost !== null && g.github_money && g.model === null ? Number(surfaceCost) : g.cost_usd == null ? null : Number(g.cost_usd)
  // why(invariant): the model rows are cut in cents together, so what they show adds to the total shown, not to the sum of each rounded alone.
  const priced = (row.by_model ?? []).filter((g) => costOf(g) !== null)
  const cents = allocateCents(priced.map((g) => costOf(g)!))
  const byModel: ProviderDayModelSpend[] = (row.by_model ?? []).map((g) => ({
    model: g.model,
    cost_usd: costOf(g) === null ? null : cents[priced.indexOf(g)]!.toFixed(2),
    tokens: g.tokens == null ? null : Number(g.tokens),
    requests: g.requests == null ? null : Number(g.requests),
    null_model_reason:
      g.model !== null
        ? null
        : g.github_money
          ? 'provider-reports-day-grain'
          : 'provider-carried-no-model',
  }))

  const laneTokens: Record<(typeof PROVIDER_DAY_TOKEN_LANES)[number], number> = {
    input: Number(row.input_tokens),
    output: Number(row.output_tokens),
    'cache-read': Number(row.cache_read_tokens),
    'cache-write': Number(row.cache_creation_tokens),
  }
  const byTokenType: ProviderDayLaneSpend[] = PROVIDER_DAY_TOKEN_LANES.filter(
    (lane) => laneTokens[lane] > 0,
  ).map((lane) => ({ token_type: lane, tokens: laneTokens[lane] }))

  return {
    ...header(row),
    provider_cost_usd: surfaceCost !== null ? usd(surfaceCost) : row.provider_cost_usd === null ? null : usd(row.provider_cost_usd),
    tokens: Number(row.tokens),
    requests: Number(row.requests),
    web_search_requests: row.web_search_requests === null ? null : Number(row.web_search_requests),
    source_count: Number(row.source_count),
    detail_state: 'observed',
    by_model: byModel,
    by_token_type: byTokenType,
  }
}

function header(row: DetailRow) {
  return {
    id: row.id,
    day: row.day,
    tool: row.tool,
    project_id: row.project_id,
    project_code: row.project_code,
    project_display_name: row.project_display_name,
    project_basis: row.project_basis,
    activity: row.activity,
    dismissed: row.dismissed,
    unallocated_cost_usd: usd(row.unallocated_cost_usd),
    unallocated_tokens: Number(row.unallocated_tokens),
    ...surfaceOf(row),
  }
}
