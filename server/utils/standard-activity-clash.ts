import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

function clash(detail: string): never {
  throw createError({
    statusCode: 409,
    statusMessage: 'Activity tag already exists',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'Activity tag already exists',
      status: 409,
      detail,
    },
  })
}

// why(invariant): a region tag and a standard activity with one name list the activity twice and split its cost, in either direction.
export async function refuseStandardActivityName(exec: Exec, regionId: string | null, label: string): Promise<void> {
  // why(invariant): two writers of one normalised name queue here until the first commits, so the second check sees the first row; every caller runs this in the transaction that writes.
  await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('activity-name:' || lower(btrim(${label})), 0))`)
  if (regionId !== null) {
    const rows = await exec.execute<{ label: string }>(sql`
      SELECT label FROM activity_type
       WHERE region_id IS NULL AND is_active = TRUE AND lower(label) = lower(btrim(${label}))
       LIMIT 1
    `)
    const hit = [...rows][0]
    if (hit) clash(`'${hit.label}' is a standard activity; use it instead of a region tag with the same name (case-insensitive).`)
    return
  }
  const rows = await exec.execute<{ label: string }>(sql`
    SELECT label FROM activity_type
     WHERE region_id IS NOT NULL AND is_active = TRUE AND lower(btrim(label)) = lower(btrim(${label}))
     LIMIT 1
  `)
  if ([...rows][0]) clash(`A region already has an active tag named '${label.trim()}'; retire it before adding a standard activity of that name (case-insensitive).`)
}
