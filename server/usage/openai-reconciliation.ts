import { sql } from 'drizzle-orm'
import type { WorkspaceTransaction } from '../reconciliation/openai/workspace-slice'
import { advisoryXactLock } from '../db/advisory-lock'
import { requestPersonRefresh } from './rollup-rebuild'
import { codexWorkspaceOtel } from './corroborated-otel'
import { CODEX_THREAD_QUERY_SOURCE } from '../../shared/usage/openai-surface'

type UsageExec = Pick<WorkspaceTransaction, 'execute'>
const dayList = (days: string[]) =>
  sql`SELECT value::date FROM unnest(${sql.param(days)}::text[]) AS value`

export async function lockOpenAiUsageDays(tx: UsageExec, days: string[]) {
  for (const day of [...new Set(days)].sort()) {
    await tx.execute(advisoryXactLock('openAiDay', day))
  }
}

export async function storedOpenAiDays(tx: UsageExec, connectionId: string): Promise<string[]> {
  const rows = await tx.execute<{ day: string }>(sql`
    SELECT usage_day::text AS day FROM openai_workspace_usage_day
     WHERE connection_id = ${connectionId}::uuid
  `)
  return rows.map((row) => row.day)
}

export async function reconcileOpenAiClosedDays(
  tx: WorkspaceTransaction,
  connectionId: string,
  days: string[],
): Promise<void> {
  if (!days.length) return
  await lockOpenAiUsageDays(tx, days)
  await tx.execute(sql`
    UPDATE attribution_record r
       SET billing_lane = 'provider-billed', emitting_org_id = p.external_id
      FROM provider_enterprise p
     WHERE p.provider = 'openai' AND p.id = ${connectionId}::uuid
       AND r.tool = 'codex' AND r.billing_lane = 'unknown'
       AND (r.ts_event AT TIME ZONE 'UTC')::date IN (${dayList(days)})
       AND r.metadata->>'openai_workspace_hash' = encode(digest('tokenscope:openai-workspace:' || lower(p.external_id), 'sha256'), 'hex')
       AND r.metadata->>'backfill' IS DISTINCT FROM 'true'
       AND (r.query_source IS DISTINCT FROM ${CODEX_THREAD_QUERY_SOURCE}
            OR r.metadata->>'codex_coverage' = 'same-day')
  `)
  await refreshOpenAiRemainders(tx, days)
}

export async function refreshOpenAiRemainders(tx: UsageExec, days: string[], teammateId?: string) {
  if (!days.length) return
  await lockOpenAiUsageDays(tx, days)
  const teammateFilter = teammateId ? sql`AND u.teammate_id = ${teammateId}::uuid` : sql``
  const existingFilter = teammateId ? sql`AND teammate_id = ${teammateId}::uuid` : sql``
  const changed = await tx.execute<{ teammate_id: string }>(sql`
    WITH daily_workspace AS (
      SELECT u.teammate_id, d.usage_day AS day, p.external_id AS workspace_id,
             encode(digest('tokenscope:openai-workspace:' || lower(p.external_id), 'sha256'), 'hex') AS workspace_hash,
             sum(d.cost_usd) FILTER (WHERE k.billing_plan = 'enterprise-usd') AS api_usd,
             sum(d.credits) FILTER (WHERE k.billing_plan = 'enterprise-credits') AS api_credits,
             sum(coalesce(d.total_tokens, d.uncached_input_tokens + d.cached_input_tokens + d.output_tokens)) AS api_tokens
        FROM openai_workspace_daily_usage d
        JOIN openai_workspace_usage_day k USING (connection_id, usage_day)
        JOIN openai_workspace_user u USING (connection_id, provider_user_id)
        JOIN provider_enterprise p ON p.id = d.connection_id AND p.provider = 'openai'
                                   AND p.reconciliation_mode = 'reconciled'
       WHERE u.teammate_id IS NOT NULL
         AND NOT d.identity_held
         AND d.usage_day IN (${dayList(days)})
         AND left(d.client_id, 6) = 'CODEX_'
         ${teammateFilter}
       GROUP BY u.teammate_id, d.usage_day, p.external_id
    ), compared AS (
      SELECT a.teammate_id, a.day,
             CASE WHEN COALESCE(l.uncertain, false) OR COALESCE(l.unpriced, false)
                  THEN 0 ELSE GREATEST(0, a.api_usd - COALESCE(l.workspace_usd, 0)) END AS usd,
             CASE WHEN COALESCE(l.uncertain, false)
                  THEN 0 ELSE GREATEST(0, a.api_tokens - COALESCE(l.workspace_tokens, 0)) END AS tokens,
             CASE WHEN COALESCE(l.uncertain, false) OR COALESCE(l.has_workspace_usage, false)
                  THEN NULL ELSE a.api_credits END AS credits
        FROM daily_workspace a
        CROSS JOIN LATERAL (${codexWorkspaceOtel({
          teammate: sql`a.teammate_id`,
          day: sql`a.day`,
          workspace: sql`a.workspace_id`,
          workspaceHash: sql`a.workspace_hash`,
        })}) l
    ), residuals AS (
      SELECT teammate_id, day, sum(usd) AS usd, sum(tokens) AS tokens, sum(credits) AS credits
        FROM compared GROUP BY teammate_id, day
    ), keys AS (
      SELECT teammate_id, day FROM residuals WHERE usd > 0 OR tokens > 0 OR credits > 0
      UNION
      SELECT teammate_id, day FROM unaccounted_usage
       WHERE tool = 'codex' AND surface = 'interactive'
         AND source = 'api-reconciled' AND day IN (${dayList(days)}) ${existingFilter}
    )
    INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, day, tool, surface, cost_usd, tokens, credits,
       source, model_gap_reason, computed_at)
    SELECT k.teammate_id, t.region_id, t.org_unit_id, k.day, 'codex', 'interactive',
           COALESCE(r.usd, 0), COALESCE(r.tokens, 0), r.credits,
           'api-reconciled', 'provider-day-grain', now()
      FROM keys k JOIN teammate t ON t.id = k.teammate_id
      LEFT JOIN residuals r USING (teammate_id, day)
    ON CONFLICT (teammate_id, day, tool, surface)
    DO UPDATE SET cost_usd = excluded.cost_usd, tokens = excluded.tokens, credits = excluded.credits,
                  computed_at = excluded.computed_at
    WHERE unaccounted_usage.source = 'api-reconciled'
      AND (unaccounted_usage.cost_usd, unaccounted_usage.tokens, unaccounted_usage.credits)
          IS DISTINCT FROM (excluded.cost_usd, excluded.tokens, excluded.credits)
    RETURNING teammate_id::text
  `)
  await requestPersonRefresh(
    tx,
    changed.map((row) => row.teammate_id),
  )
}
