import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { rollupLive } from '../usage/m365-lane'
import { resolveServerClock, shiftUtcDay } from '../../shared/reports/clock'
import {
  COPILOT_AGENT_TOOL,
  COPILOT_APP_TOOL,
  COPILOT_CLI_TOOL,
} from '../../shared/usage/github-surface'
import {
  CLASSIFICATION_HEALTH_DAYS,
  CLASSIFICATION_TARGETS,
  type ClassificationHealth,
  type ClassificationHealthRow,
  type ClassificationHealthTool,
} from '../../shared/classification/rules'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const HEALTH_TOOLS: Record<ClassificationHealthTool, readonly string[]> = {
  'claude-code': ['claude-code'],
  copilot: [COPILOT_CLI_TOOL, COPILOT_APP_TOOL, COPILOT_AGENT_TOOL],
}

export function lateDropGroup(tool: string): ClassificationHealthTool {
  return tool === 'claude-code' ? 'claude-code' : 'copilot'
}

export function share(part: number, whole: number): number | null {
  return whole > 0 ? Math.min(1, part / whole) : null
}

// why(invariant): the window is the last 30 settled UTC days from the server clock, so a day still filling never reads as a dip.
export async function classificationHealth(tx: Tx, now: Date): Promise<ClassificationHealth> {
  const clock = resolveServerClock(now)
  const through = clock.settledThrough
  const from = shiftUtcDay(through, -(CLASSIFICATION_HEALTH_DAYS - 1))

  const spend = await tx.execute<{
    tool: string
    spend: string
    placed: string
    classified: string
  }>(sql`
    SELECT r.tool,
           COALESCE(SUM(r.cost_usd), 0)::text AS spend,
           COALESCE(SUM(r.cost_usd) FILTER (WHERE r.project_id IS NOT NULL), 0)::text AS placed,
           COALESCE(SUM(r.cost_usd) FILTER (WHERE r.activity IS NOT NULL), 0)::text AS classified
      FROM ${rollupLive} r
     WHERE r.day >= ${from}::date AND r.day <= ${through}::date
       AND r.tool IN ${[...HEALTH_TOOLS['claude-code'], ...HEALTH_TOOLS.copilot]}
     GROUP BY r.tool
  `)
  const drops = await tx.execute<{ tool: string; n: number }>(sql`
    SELECT tool, COALESCE(SUM(count), 0)::int AS n
      FROM classification_late_drop
     WHERE day >= ${from}::date AND day <= ${through}::date
     GROUP BY tool
  `)

  const tools: ClassificationHealthRow[] = (
    Object.keys(HEALTH_TOOLS) as ClassificationHealthTool[]
  ).map((group) => {
    const mine = [...spend].filter((r) => HEALTH_TOOLS[group].includes(r.tool))
    const total = mine.reduce((a, r) => a + Number(r.spend), 0)
    const placed = mine.reduce((a, r) => a + Number(r.placed), 0)
    const classified = mine.reduce((a, r) => a + Number(r.classified), 0)
    return {
      tool: group,
      spend_usd: total,
      with_project_usd: placed,
      with_activity_usd: classified,
      placed_share: share(placed, total),
      classified_share: share(classified, total),
      late_drops: [...drops]
        .filter((d) => lateDropGroup(d.tool) === group)
        .reduce((a, d) => a + d.n, 0),
    }
  })
  return { from, through, targets: { ...CLASSIFICATION_TARGETS }, tools }
}
