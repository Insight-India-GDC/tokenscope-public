import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { ACTIVITY_LABEL_MAX, cleanDisplayText } from '../../shared/schemas/display-text'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export function activityDisplayLabel(s: string): string {
  return s === s.toLowerCase() ? s.replace(/\b\w/g, (c) => c.toUpperCase()) : s
}

export type ActivityVocabulary = ReadonlyMap<string, string>

export async function loadActivityVocabulary(exec: Exec, regionId: string): Promise<ActivityVocabulary> {
  const rows = await exec.execute<{ label: string }>(sql`
    SELECT label FROM activity_type
     WHERE is_active = TRUE
       AND (region_id IS NULL OR region_id = ${regionId}::uuid)
     ORDER BY (region_id IS NULL) DESC, sort_order, lower(label)
  `)
  const out = new Map<string, string>()
  for (const r of rows) {
    const label = cleanDisplayText(activityDisplayLabel(r.label), ACTIVITY_LABEL_MAX)
    if (!label) continue
    const key = label.toLowerCase()
    if (!out.has(key)) out.set(key, label)
  }
  return out
}

export interface PresetItem {
  label: string
  description: string | null
  rollsUp: string
}

export interface ActivityPresetList {
  id: string
  name: string
  items: PresetItem[]
}

export async function loadPreset(exec: Exec, presetId: string): Promise<ActivityPresetList | null> {
  const [head] = await exec.execute<{ name: string }>(sql`SELECT name FROM activity_preset WHERE id = ${presetId}::uuid`)
  if (!head) return null
  const rows = await exec.execute<{ label: string; description: string | null; rolls_up: string }>(sql`
    SELECT i.label, i.description, at.label AS rolls_up
      FROM activity_preset_item i JOIN activity_type at ON at.id = i.rolls_up_to
     WHERE i.preset_id = ${presetId}::uuid
     ORDER BY i.sort_order, lower(i.label)
  `)
  const items: PresetItem[] = []
  for (const r of rows) {
    const label = cleanDisplayText(r.label, ACTIVITY_LABEL_MAX)
    if (label) items.push({ label, description: r.description, rollsUp: activityDisplayLabel(r.rolls_up) })
  }
  return { id: presetId, name: head.name, items }
}

export async function presetOfProject(exec: Exec, projectId: string, regionId: string): Promise<string | null> {
  const [row] = await exec.execute<{ id: string | null }>(sql`
    SELECT activity_preset_id::text AS id FROM project WHERE id = ${projectId}::uuid AND region_id = ${regionId}::uuid
  `)
  return row?.id ?? null
}

export async function presetOfSession(exec: Exec, teammateId: string, sessionId: string, repo?: string): Promise<string | null> {
  // why(invariant): the session's budget, in the order placement decides it: the person's own tag, then the budget its rows landed on, then its folder's binding (the repo set_work sends, or the session's report), which is all an orchestrator's first call at session start can see before the joiner has written a row; a session the person put on no budget takes no budget's tags, whatever its folder is bound to
  const [row] = await exec.execute<{ id: string | null }>(sql`
    WITH report AS (
      SELECT sir.repo_fingerprint, sir.launch_code_hash
        FROM session_instance_report sir
        JOIN instance_attestation ia ON ia.instance_id = sir.instance_id AND ia.teammate_id = ${teammateId}::uuid
       WHERE sir.claude_session_id = ${sessionId}
       LIMIT 1)
    SELECT p.activity_preset_id::text AS id
      FROM project p
     WHERE p.id = COALESCE(
             (SELECT sa.project_id FROM session_assignment sa
               WHERE sa.claude_session_id = ${sessionId} AND sa.teammate_id = ${teammateId}::uuid),
             (SELECT ar.project_id FROM attribution_record ar
               WHERE ar.claude_session_id = ${sessionId} AND ar.teammate_id = ${teammateId}::uuid AND ar.project_id IS NOT NULL
               ORDER BY ar.ts_event DESC LIMIT 1),
             (SELECT m.project_id FROM repo_project_map m
               WHERE m.repo_fingerprint = COALESCE(${repo ?? null}::text, (SELECT repo_fingerprint FROM report)) AND m.effective_to IS NULL
               ORDER BY m.effective_from DESC LIMIT 1),
             (SELECT lp.id FROM project lp WHERE lp.code_hash = (SELECT launch_code_hash FROM report) LIMIT 1))
       AND NOT EXISTS (SELECT 1 FROM session_assignment sa
                        WHERE sa.claude_session_id = ${sessionId} AND sa.teammate_id = ${teammateId}::uuid AND sa.no_project)
  `)
  return row?.id ?? null
}

export async function loadSessionActivityVocabulary(
  exec: Exec,
  regionId: string,
  teammateId: string,
  sessionId: string,
  repo?: string,
): Promise<{ vocab: ActivityVocabulary; rollUps: ReadonlyMap<string, string> }> {
  const vocab = new Map(await loadActivityVocabulary(exec, regionId))
  const rollUps = new Map<string, string>()
  const presetId = await presetOfSession(exec, teammateId, sessionId, repo)
  const preset = presetId ? await loadPreset(exec, presetId) : null
  for (const item of preset?.items ?? []) {
    const key = item.label.toLowerCase()
    if (!vocab.has(key)) vocab.set(key, item.label)
    rollUps.set(key, item.rollsUp)
  }
  return { vocab, rollUps }
}

export function matchActivityVocabulary(vocab: ActivityVocabulary, emitted: string | undefined): string | null {
  if (!emitted) return null
  return vocab.get(emitted.trim().toLowerCase()) ?? null
}
