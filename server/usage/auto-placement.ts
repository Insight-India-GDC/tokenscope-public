import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { REPO_FINGERPRINT_RE } from '../../shared/work/stretch'
import { detectionOrgOn, detectionSwitchFor } from '../work/settings'

type Exec = PostgresJsDatabase<Record<string, unknown>>

export const isFingerprint = (v: unknown): v is string =>
  typeof v === 'string' && REPO_FINGERPRINT_RE.test(v)

// why(invariant): one rule for "is auto-classification on" in placement: the organisation switch is on AND its on-from date has passed (detectionOrgOn, the rule the plugin settings use); the clock is passed in by the caller, never read here.
export async function autoClassificationOn(
  exec: Exec,
  regionId: string | null,
  nowEpochSeconds: number,
): Promise<boolean> {
  const { switchValue, onFromSeconds } = await detectionSwitchFor(exec, regionId)
  return detectionOrgOn(switchValue, onFromSeconds, new Date(nowEpochSeconds * 1000))
}

export interface BindingInterval {
  projectId: string
  codeHash: string
  fromMs: number
  toMs: number | null
}

interface IntervalRow extends Record<string, unknown> {
  fingerprint: string
  project_id: string
  code_hash: string
  from_ms: string
  to_ms: string | null
}

// why(invariant): a binding history is read whole per fingerprint (a handful of rows on an indexed column) and resolved at each record's own time, so a binding change reaches only work after its effective_from.
export async function loadBindingHistory(
  exec: Exec,
  fingerprints: readonly string[],
): Promise<Map<string, BindingInterval[]>> {
  const out = new Map<string, BindingInterval[]>()
  const wanted = [...new Set(fingerprints.filter(isFingerprint))]
  if (wanted.length === 0) return out
  const rows = await exec.execute<IntervalRow>(sql`
    SELECT m.repo_fingerprint AS fingerprint, m.project_id::text AS project_id, p.code_hash,
           (EXTRACT(EPOCH FROM m.effective_from) * 1000)::bigint::text AS from_ms,
           (EXTRACT(EPOCH FROM m.effective_to) * 1000)::bigint::text AS to_ms
      FROM repo_project_map m
      JOIN project p ON p.id = m.project_id
     WHERE m.repo_fingerprint = ANY(${sql.param(wanted)}::text[])
  `)
  for (const r of rows) {
    const list = out.get(r.fingerprint) ?? []
    list.push({
      projectId: r.project_id,
      codeHash: r.code_hash,
      fromMs: Number(r.from_ms),
      toMs: r.to_ms === null ? null : Number(r.to_ms),
    })
    out.set(r.fingerprint, list)
  }
  return out
}

export function bindingAt(
  history: readonly BindingInterval[] | undefined,
  atMs: number,
): BindingInterval | null {
  if (!history) return null
  return history.find((h) => h.fromMs <= atMs && (h.toMs === null || atMs < h.toMs)) ?? null
}

// why(invariant): the launch claim is honoured only when it names a registered project; an unknown hash leaves the work waiting rather than recording an unknown-project audit for something the person never tagged.
export async function projectIdByCodeHash(exec: Exec, codeHash: string): Promise<string | null> {
  const [row] = await exec.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM project WHERE code_hash = ${codeHash} LIMIT 1`,
  )
  return row?.id ?? null
}
