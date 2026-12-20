// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/work-client.mjs. Re-generate with: npm run sync:copilot-plugin
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { accessCachePath, bearerInstance, readBoundAccessToken, resolveStorePath } from './device-store.mjs'
import { assertSafeEndpoint } from './endpoint-guard.mjs'
import { sanitizeRules } from './work-rules.mjs'

// why(invariant): mirrors shared/work/stretch.ts (WORK_SOURCES, SetWorkBody, SetWorkResult, WorkSourceSettings); plugins cannot import TypeScript.
export const WORK_SOURCES = ['person', 'orchestrator', 'assistant', 'detection']
export const NOT_APPLIED_REASONS = ['overruled', 'source-off', 'opted-out']

const TIMEOUT_MS = 3000
const SETTINGS_MAX_AGE_MS = 14 * 24 * 3600 * 1000

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    // absent-ok: a missing or unreadable value means detection stays off
    return null
  }
}

export function workUrl(bearerEndpoint, leaf) {
  const endpoint = String(bearerEndpoint ?? '').trim()
  if (!endpoint || !bearerInstance(endpoint)) return null
  const url = endpoint.replace(/\/bearer$/, `/${leaf}`)
  if (url === endpoint) return null
  try {
    assertSafeEndpoint(url, { allowLoopback: true })
  } catch {
    // absent-ok: a missing or unreadable value means detection stays off
    return null
  }
  return url
}

export function resolveCredential({ tool, dir, env = {} }) {
  let bearerEndpoint
  if (tool === 'claude-code') bearerEndpoint = String(env.TOKENSCOPE_BEARER_ENDPOINT || '').trim()
  else bearerEndpoint = String(readJson(resolveStorePath(tool, dir))?.bearer_endpoint || '').trim()
  if (!bearerEndpoint) return { ok: false, reason: 'not-configured' }
  const token = readBoundAccessToken(readJson(accessCachePath(tool, dir)), bearerEndpoint)
  if (!token) return { ok: false, reason: 'no-token' }
  return { ok: true, bearerEndpoint, token, instanceId: bearerInstance(bearerEndpoint) }
}

export async function call({ cred, leaf, method, body, fetchImpl = fetch, timeoutMs = TIMEOUT_MS }) {
  if (!cred?.ok) return { ok: false, reason: cred?.reason ?? 'not-configured' }
  const url = workUrl(cred.bearerEndpoint, leaf)
  if (!url) return { ok: false, reason: 'bad-endpoint' }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  let res
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${cred.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: ctrl.signal,
      // why(security): never follow a redirect: it would re-send the credential to a URL the guard did not check.
      redirect: 'error',
    })
  } catch {
    clearTimeout(t)
    return { ok: false, reason: 'fetch-failed' }
  }
  let json
  try {
    json = await res.json()
  } catch {
    json = null
  }
  clearTimeout(t)
  if (!res.ok) {
    const detail = typeof json?.detail === 'string' ? json.detail.slice(0, 300) : null
    return { ok: false, reason: `http-${res.status}`, status: res.status, detail }
  }
  return { ok: true, status: res.status, body: json }
}

export async function postWork({ cred, body, fetchImpl, timeoutMs }) {
  const r = await call({ cred, leaf: 'work', method: 'POST', body, fetchImpl, timeoutMs })
  if (!r.ok) return r
  const out = r.body && typeof r.body === 'object' ? r.body : {}
  return { ok: true, result: { ...out, applied: out.applied === true } }
}

function validSettings(b) {
  const part = (p) =>
    p && typeof p === 'object'
      ? { org_on: p.org_on === true, opted_out: p.opted_out === true, effective: p.effective === true }
      : null
  const assistant = part(b?.assistant)
  const detection = part(b?.detection)
  if (!assistant || !detection) return null
  // why(invariant): rules ride beside the switches; a server that predates them sends none, which is no rules (never an error), and the cache then keeps what it last held.
  return Array.isArray(b?.rules) ? { assistant, detection, rules: sanitizeRules(b.rules) } : { assistant, detection }
}

export async function getWorkSettings({ cred, fetchImpl, timeoutMs }) {
  const r = await call({ cred, leaf: 'work-settings', method: 'GET', fetchImpl, timeoutMs })
  if (!r.ok) return r
  const settings = validSettings(r.body)
  return settings ? { ok: true, settings } : { ok: false, reason: 'bad-json' }
}

export async function putWorkSettings({ cred, preference, fetchImpl, timeoutMs }) {
  const r = await call({ cred, leaf: 'work-settings', method: 'PUT', body: preference, fetchImpl, timeoutMs })
  if (!r.ok) return r
  const settings = validSettings(r.body)
  return settings ? { ok: true, settings } : { ok: false, reason: 'bad-json' }
}

export function settingsCachePath(dir, tool) {
  return join(dir, `work-settings.${tool}.json`)
}

export function writeSettingsCache(dir, tool, settings, instanceId, now = Date.now()) {
  const path = settingsCachePath(dir, tool)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
    const rules = settings.rules ?? readCachedRules(dir, tool)
    writeFileSync(tmp, `${JSON.stringify({ instance: instanceId ?? null, checkedAt: new Date(now).toISOString(), ...settings, rules })}\n`, { mode: 0o600 })
    renameSync(tmp, path)
    return true
  } catch {
    // absent-ok: a missing or unreadable value means detection stays off
    return false
  }
}

export function readSettingsCache(dir, tool) {
  const raw = readJson(settingsCachePath(dir, tool))
  const settings = validSettings(raw)
  const at = Date.parse(raw?.checkedAt)
  return settings && Number.isFinite(at) ? { ...settings, checkedAt: at, instance: raw.instance ?? null } : null
}

export function readCachedRules(dir, tool) {
  return sanitizeRules(readJson(settingsCachePath(dir, tool))?.rules)
}

export function detectionEffective(dir, tool, now = Date.now()) {
  const c = readSettingsCache(dir, tool)
  return !!c && c.detection.effective && now - c.checkedAt < SETTINGS_MAX_AGE_MS
}

// why(security): the repo fingerprint and launch hash are sent only while the organisation's switch is on, as last heard from the server; no cache, a stale one or switch off sends neither.
export function placementAllowed(dir, tool, now = Date.now()) {
  const c = readSettingsCache(dir, tool)
  return !!c && c.detection.org_on && now - c.checkedAt < SETTINGS_MAX_AGE_MS
}

export async function refreshSettingsCache({ tool, dir, cred, fetchImpl, now }) {
  const r = await getWorkSettings({ cred, fetchImpl })
  if (!r.ok) return r
  writeSettingsCache(dir, tool, r.settings, cred.instanceId, now)
  return r
}
