import { sql } from 'drizzle-orm'
import { withMachineRls, type MachineIdentity } from '../db/machine-rls'
import { utcDay } from '../../shared/reports/clock'

export async function countLateDrop(
  identity: MachineIdentity,
  tool: string,
  now: Date,
): Promise<void> {
  await withMachineRls(identity, async (tx) => {
    await tx.execute(sql`
      INSERT INTO classification_late_drop (day, tool, count)
      VALUES (${utcDay(now.getTime())}::date, ${tool}, 1)
      ON CONFLICT (day, tool) DO UPDATE SET count = classification_late_drop.count + 1
    `)
  })
}
