import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertConfinedPath } from '../../plugin/scripts/argv-guard.mjs'
import { assertStoreConsistent, deviceStorePath } from '../../plugin/scripts/device-store.mjs'
import { assertSafeEndpoint, unsafeEndpointError } from '../../plugin/scripts/endpoint-guard.mjs'

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

function stateDir(home) {
  return assertConfinedPath(join(home, '.tokenscope'), {
    flag: 'TokenScope state directory',
    roots: [home],
    refuseInsideRepo: true,
  })
}

export function operatorCodexOrigin(home) {
  const path = join(stateDir(home), 'codex-server-url')
  let configuredOrigin
  try {
    const info = lstatSync(path)
    if (
      !info.isFile() ||
      (process.getuid && (info.uid !== process.getuid() || info.mode & 0o022))
    ) {
      throw new Error('untrusted origin file')
    }
    configuredOrigin = readFileSync(path, 'utf8').trim()
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw unsafeEndpointError('The configured Codex origin in ~/.tokenscope/codex-server-url', err)
  }
  try {
    const url = assertSafeEndpoint(configuredOrigin, { allowLoopback: true })
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('origin file must contain an origin')
    }
    return url.origin
  } catch (err) {
    throw unsafeEndpointError('The configured Codex origin in ~/.tokenscope/codex-server-url', err)
  }
}

export function validateCodexEnrollment(store) {
  try {
    assertStoreConsistent('codex', store)
  } catch {
    throw new Error('Invalid Codex instance or credential configuration.')
  }
  if (
    !UUID.test(store.instance_id) ||
    !UUID.test(store.oauth_client_id) ||
    store.logs_protocol !== 'http/protobuf'
  ) {
    throw new Error('Invalid Codex instance or log protocol.')
  }
  const origin = new URL(store.bearer_endpoint).origin
  if (
    store.bearer_endpoint !== `${origin}/api/v1/instances/${store.instance_id}/bearer` ||
    store.oauth_token_endpoint !== `${origin}/api/v1/oauth/token`
  ) {
    throw new Error('Codex credential endpoints must match the TokenScope instance and origin.')
  }
  let logs
  try {
    logs = assertSafeEndpoint(store.logs_endpoint, { allowLoopback: true })
  } catch (err) {
    throw unsafeEndpointError('Codex logs endpoint', err)
  }
  if (!['http:', 'https:'].includes(logs.protocol) || logs.username || logs.password || logs.hash) {
    throw new Error('Invalid Codex logs endpoint.')
  }
  return origin
}

export function codexEnrollmentStatus(home) {
  try {
    const store = readCodexEnrollment(home)
    return {
      tool: 'codex',
      enrolled: true,
      instance_id: store.instance_id,
      bearer_host: new URL(store.bearer_endpoint).host,
    }
  } catch (err) {
    return {
      tool: 'codex',
      enrolled: false,
      reason: err.code === 'ENOENT' ? 'no-enrolment' : 'invalid-enrolment',
    }
  }
}

export function readCodexEnrollment(home) {
  const path = deviceStorePath('codex', stateDir(home))
  const info = lstatSync(path)
  if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error('Codex credential file must be a private regular file.')
  }
  let store
  try {
    store = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('Could not read the Codex credential file.')
  }
  validateCodexEnrollment(store)
  return store
}

export function saveCodexEnrollment(home, response, apiBase) {
  const bundle = response?.telemetry?.codex
  if (response?.tool !== 'codex' || !bundle)
    throw new Error('The handoff did not redeem a Codex instance.')
  const store = {
    version: 2,
    tool: 'codex',
    instance_id: response.instance_id,
    bearer_endpoint: response.bearer_endpoint,
    oauth_token_endpoint: response.oauth_token_endpoint,
    oauth_client_id: response.oauth_client_id,
    oauth_refresh_token: response.oauth_refresh_token,
    otel_resource_attributes: bundle.OTEL_RESOURCE_ATTRIBUTES,
    logs_endpoint: bundle.TOKENSCOPE_LOGS_ENDPOINT,
    logs_protocol: bundle.TOKENSCOPE_LOGS_PROTOCOL,
  }
  if (validateCodexEnrollment(store) !== apiBase)
    throw new Error('Codex credential endpoints must match the redeem origin.')

  const dir = stateDir(home)
  const path = deviceStorePath('codex', dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporaryPath = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporaryPath, JSON.stringify(store, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporaryPath, path)
  } finally {
    rmSync(temporaryPath, { force: true })
  }
  return {
    tool: 'codex',
    enrolled: true,
    instance_id: store.instance_id,
    bearer_host: new URL(apiBase).host,
  }
}
