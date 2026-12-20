// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-capture-marker.mjs. Re-generate with: npm run sync:copilot-plugin
import fs from 'node:fs'
import { join } from 'node:path'
import { TOKENSCOPE_DIR } from './copilot-emit.mjs'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const MARKER_DIRNAME = 'copilot-capture'
const KEEP_MS = 14 * 24 * 3600 * 1000

// why(invariant): a Copilot session is forwarded by the span forwarder unless the usage extension left this marker, written once it is really sending that session's usage (settings saying "on" prove nothing: prompt mode can refuse the launch).
export function markCaptured(sessionId, { dir = TOKENSCOPE_DIR, now = Date.now } = {}) {
  if (!SAFE_ID.test(String(sessionId ?? ''))) return false
  const base = join(dir, MARKER_DIRNAME)
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(base, sessionId), String(now()), { mode: 0o600 })
  } catch {
    // absent-ok: an unwritable marker means the forwarder also sends this session; a rare double count beats a lost one
    return false
  }
  try {
    for (const f of fs.readdirSync(base)) {
      const p = join(base, f)
      if (now() - fs.statSync(p).mtimeMs > KEEP_MS) fs.rmSync(p, { force: true })
    }
  } catch {
    // absent-ok: pruning is best-effort
  }
  return true
}

export function isCaptured(sessionId, { dir = TOKENSCOPE_DIR } = {}) {
  if (!SAFE_ID.test(String(sessionId ?? ''))) return false
  try {
    return fs.statSync(join(dir, MARKER_DIRNAME, sessionId)).isFile()
  } catch {
    // absent-ok: no marker file means the extension did not capture this session, so the forwarder sends it
    return false
  }
}

export function spanSessionId(span) {
  const attrs = span?.attributes
  const v = Array.isArray(attrs)
    ? attrs.find((a) => a?.key === 'gen_ai.conversation.id')?.value?.stringValue
    : attrs?.['gen_ai.conversation.id']
  return typeof v === 'string' ? v : ''
}

export function withoutCapturedSessions(spans, opts) {
  return spans.filter((s) => !isCaptured(spanSessionId(s), opts))
}
