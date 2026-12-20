import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { USE_CASE_LABEL_MAX } from '../../shared/work/stretch'
import { cleanDisplayText } from '../../shared/schemas/display-text'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export async function loadUseCaseLabels(exec: Exec, regionId: string, activityLabel: string): Promise<string[]> {
  const rows = await exec.execute<{ label: string }>(sql`
    SELECT uc.label
      FROM activity_use_case uc
      JOIN activity_type at ON at.id = uc.activity_type_id
     WHERE uc.is_active = TRUE AND at.is_active = TRUE
       AND (uc.region_id IS NULL OR uc.region_id = ${regionId}::uuid)
       AND (at.region_id IS NULL OR at.region_id = ${regionId}::uuid)
       AND lower(at.label) = lower(${activityLabel})
     ORDER BY (uc.region_id IS NULL) DESC, uc.sort_order, lower(uc.label)
  `)
  const out: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const label = cleanDisplayText(r.label, USE_CASE_LABEL_MAX)
    if (!label || seen.has(label.toLowerCase())) continue
    seen.add(label.toLowerCase())
    out.push(label)
  }
  return out
}

export function matchUseCase(labels: readonly string[], wanted: string): string | null {
  const key = wanted.trim().toLowerCase()
  return labels.find((l) => l.toLowerCase() === key) ?? null
}

export async function loadUseCasesByActivity(exec: Exec, regionId: string): Promise<Map<string, string[]>> {
  const rows = await exec.execute<{ activity: string; label: string }>(sql`
    SELECT lower(at.label) AS activity, uc.label
      FROM activity_use_case uc
      JOIN activity_type at ON at.id = uc.activity_type_id
     WHERE uc.is_active = TRUE AND at.is_active = TRUE
       AND (uc.region_id IS NULL OR uc.region_id = ${regionId}::uuid)
       AND (at.region_id IS NULL OR at.region_id = ${regionId}::uuid)
     ORDER BY (uc.region_id IS NULL) DESC, uc.sort_order, lower(uc.label)
  `)
  const out = new Map<string, string[]>()
  for (const r of rows) {
    const list = out.get(r.activity) ?? []
    const label = cleanDisplayText(r.label, USE_CASE_LABEL_MAX)
    if (label && !list.some((x) => x.toLowerCase() === label.toLowerCase())) list.push(label)
    out.set(r.activity, list)
  }
  return out
}
