import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { CACHE_READS_ARM_MINUTES } from './cache-reads-handoff'

type Db = PostgresJsDatabase<typeof schema>

export const UNPRICED_TOKENS_HANDOFF_KEY = 'unpriced-tokens-0258'

export type UnpricedTokensHandoffState = 'armed' | 'rebuild' | 'done'

// why(invariant): Codex rows written before migration 0258 read zero unpriced tokens; this rebuilds Codex's days once so a partly priced day is flagged. The new code's own scheduled run queues it after the previous revision's workers have drained, never the migration (as cache-reads-handoff.ts). Days the rebuild cannot reach (below an enabled provider archive floor) keep the whole-row reading, as before 0258.
export async function advanceUnpricedTokensHandoff(db: Db): Promise<UnpricedTokensHandoffState> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${UNPRICED_TOKENS_HANDOFF_KEY}))`)
    const [row] = [
      ...(await tx.execute<{ value: string; age_minutes: number }>(sql`
        SELECT value, (EXTRACT(EPOCH FROM (now() - updated_at)) / 60)::float8 AS age_minutes
          FROM kv_store WHERE mount = 'usage-rollup' AND key = ${UNPRICED_TOKENS_HANDOFF_KEY}`)),
    ]
    const save = async (v: UnpricedTokensHandoffState) => {
      await tx.execute(sql`
        INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${UNPRICED_TOKENS_HANDOFF_KEY}, ${v})
        ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
    }

    if (!row) {
      await save('armed')
      return 'armed'
    }
    if (row.value === 'done') return 'done'

    if (row.value === 'armed') {
      if (row.age_minutes < CACHE_READS_ARM_MINUTES) return 'armed'
      const [first] = [
        ...(await tx.execute<{ day: string | null }>(sql`
          SELECT MIN(day)::text AS day FROM usage_rollup_daily WHERE tool = ${CODEX_TOOL} AND day <= usage_today()`)),
      ]
      if (!first?.day) {
        await save('done')
        return 'done'
      }
      await tx.execute(sql`
        SELECT request_rollup_rebuild(
          ${UNPRICED_TOKENS_HANDOFF_KEY}, NULL, ${first.day}::date, usage_today(), ${CODEX_TOOL},
          '0258: unpriced tokens apart in the rollup')`)
      await save('rebuild')
      return 'rebuild'
    }

    const [r] = [
      ...(await tx.execute<{ pending: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = ${UNPRICED_TOKENS_HANDOFF_KEY}) AS pending`)),
    ]
    if (r!.pending) return 'rebuild'
    await save('done')
    return 'done'
  })
}
