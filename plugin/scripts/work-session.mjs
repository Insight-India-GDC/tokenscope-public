import { refreshSettingsCache, resolveCredential } from './work-client.mjs'
import { releaseOffStopForSession } from './work-feed.mjs'

const TOOL = 'claude-code'

export async function refreshWorkSettings({ sessionId, env = {}, dir, fetchImpl } = {}) {
  try {
    await releaseOffStopForSession(dir, sessionId)
  } catch {
    // why(invariant): releasing a stop is best effort; a missing or unreadable state file needs none
  }
  const cred = resolveCredential({ tool: TOOL, dir, env })
  if (!cred.ok) return { ok: false, reason: cred.reason }
  const r = await refreshSettingsCache({ tool: TOOL, dir, cred, fetchImpl })
  return r.ok ? { ok: true } : { ok: false, reason: r.reason }
}
