#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../scripts/is-main.mjs'
import * as fs from 'node:fs'
import { enrollIfNeeded, stateDir } from '../scripts/enroll.mjs'
import { refreshSettingsCache, resolveCredential } from '../scripts/work-client.mjs'

const __dir = dirname(fileURLToPath(import.meta.url))
const action = process.argv[2] ?? 'start'

const forwarderPath = resolve(__dir, '..', 'scripts', 'copilot-forwarder.mjs')

export function resolveProjectDir() {
  const fromEnv = (process.env.COPILOT_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || '').trim()
  return fromEnv || process.cwd()
}

function spawnForwarder() {
  const tokenscopeDir = stateDir()
  try { fs.mkdirSync(tokenscopeDir, { recursive: true }) } catch { /* pre-exists */ }
  const logFd = fs.openSync(join(tokenscopeDir, 'forwarder.log'), 'a')

  const child = spawn(process.execPath, [forwarderPath, 'start'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env },
    cwd: resolveProjectDir(),
  })
  child.unref()
  fs.closeSync(logFd)
}

// why(invariant): the legacy forwarder sends placement hashes only while the cached organisation switch is fresh, and nothing else refreshes that cache in a session the extension does not join; one capped read at session start keeps it fresh. A failed read keeps the last answer for as long as the cache is valid, as in every other client.
export async function refreshPlacementSettings({ dir = stateDir(), refresh = refreshSettingsCache, credential = resolveCredential, capMs = 3000 } = {}) {
  try {
    const cred = credential({ tool: 'copilot-cli', dir })
    if (!cred.ok) return false
    let timer
    const capped = new Promise((r) => { timer = setTimeout(() => r(null), capMs) })
    const r = await Promise.race([refresh({ tool: 'copilot-cli', dir, cred }), capped])
    clearTimeout(timer)
    return !!r?.ok
  } catch {
    // absent-ok: a failed read leaves the last answer in force until it expires; the session still starts and its usage still goes.
    return false
  }
}

const isDirectRun = isMainModule(import.meta.url)

if (isDirectRun && (action === 'start' || action === '--start')) {
  enrollIfNeeded()
    .catch(() => {
      /* fail-open: never break session start over enrolment */
    })
    .then(() => refreshPlacementSettings())
    .finally(() => {
      try {
        spawnForwarder()
      } finally {
        process.exit(0)
      }
    })
} else if (isDirectRun) {
  const result = spawnSync(process.execPath, [forwarderPath, 'stop'], {
    stdio: 'inherit',
    env: { ...process.env },
    cwd: resolveProjectDir(),
  })
  process.exit(result.status ?? 0)
}

