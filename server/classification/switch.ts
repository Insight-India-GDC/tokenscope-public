import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { DETECTION_ON_FROM_KEY, WORK_SOURCE_SWITCH_KEYS } from '../../shared/work/stretch'
import type { ClassificationSwitchBody } from '../../shared/classification/rules'
import { detectionOrgOn, onFromIso } from '../work/settings'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type ClassificationSwitchState = 'on' | 'pending' | 'off'

export interface ClassificationSwitch {
  state: ClassificationSwitchState
  on_from: string | null
}

export async function readClassificationSwitch(tx: Tx, now: Date): Promise<ClassificationSwitch> {
  const rows = await tx.execute<{ key: string; value: string }>(sql`
    SELECT key, value_numeric::text AS value FROM governance_setting
     WHERE scope_type = 'platform' AND key IN (${WORK_SOURCE_SWITCH_KEYS.detection}, ${DETECTION_ON_FROM_KEY})
  `)
  const value = (key: string) => Number([...rows].find((r) => r.key === key)?.value ?? 0)
  const on = value(WORK_SOURCE_SWITCH_KEYS.detection)
  const onFrom = value(DETECTION_ON_FROM_KEY)
  const state: ClassificationSwitchState =
    on !== 1 ? 'off' : detectionOrgOn(on, onFrom, now) ? 'on' : 'pending'
  return { state, on_from: onFromIso(onFrom) }
}

async function put(tx: Tx, key: string, value: number, teammateId: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric, updated_by)
    VALUES (${key}, 'platform', NULL, ${value}, ${teammateId}::uuid)
    ON CONFLICT (key) WHERE scope_type = 'platform'
    DO UPDATE SET value_numeric = EXCLUDED.value_numeric, updated_by = EXCLUDED.updated_by, updated_at = now()
  `)
}

// why(invariant): "on now" clears the date in the same transaction as the switch, so the two keys never disagree about when classification starts.
export async function applyClassificationSwitch(
  tx: Tx,
  body: ClassificationSwitchBody,
  teammateId: string,
): Promise<void> {
  if (body.action === 'on-now') {
    await put(tx, WORK_SOURCE_SWITCH_KEYS.detection, 1, teammateId)
    await put(tx, DETECTION_ON_FROM_KEY, 0, teammateId)
  } else {
    await put(tx, WORK_SOURCE_SWITCH_KEYS.detection, 0, teammateId)
  }
}
