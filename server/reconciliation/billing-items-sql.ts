import { sql } from 'drizzle-orm'

// why(provider): a ledger row built from GitHub billing carries its usage items in raw (one envelope, or an array of them when logins were merged); a metrics one-line row does not.
export function rawHasBillingItemsSql(alias: string) {
  const raw = sql.raw(`${alias}.raw`)
  return sql`(CASE
    WHEN jsonb_typeof(${raw}) = 'array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(${raw}) e WHERE jsonb_typeof(e) = 'object' AND e ? 'items')
    WHEN jsonb_typeof(${raw}) = 'object' THEN ${raw} ? 'items'
    ELSE false END)`
}

export function rawHasBillingItems(raw: unknown): boolean {
  const has = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v) && 'items' in (v as object)
  return Array.isArray(raw) ? raw.some(has) : has(raw)
}

// why(invariant): only App-mode billing lines are barred from a closed month; PAT-mode lines have always corrected a recorded month.
export function rawIsAppBilling(raw: unknown): boolean {
  const is = (v: unknown) => !!v && typeof v === 'object' && (v as { via?: unknown }).via === 'app-billing'
  return Array.isArray(raw) ? raw.some(is) : is(raw)
}
