import http from 'node:http'
import https from 'node:https'
import { validateCodexEnrollment } from './codex-device-store.mjs'
import { codexUsageEnvelope } from './codex-usage.mjs'
import { encodeExportLogsServiceRequest } from '../../plugin/scripts/otlp-logs.mjs'

const MAX_RESPONSE_BYTES = 64 * 1024
const TIMEOUT_MS = 10_000
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=-]+$/

function requestEndpoint(endpoint, { method, headers, body, timeout = TIMEOUT_MS }) {
  const url = new URL(endpoint)
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method,
        headers,
        signal: AbortSignal.timeout(timeout),
      },
      async (response) => {
        try {
          const chunks = []
          let bytes = 0
          for await (const chunk of response) {
            bytes += chunk.length
            if (bytes > MAX_RESPONSE_BYTES) throw new Error('Oversize response')
            chunks.push(chunk)
          }
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks, bytes),
          })
        } catch {
          reject(new Error('Unreadable response'))
        }
      },
    )
    request.on('error', reject)
    request.end(body)
  })
}

async function exchange(request, label, url, options) {
  let response
  try {
    response = await request(url, options)
  } catch {
    throw new Error(`Codex ${label} could not complete.`)
  }
  if (!Number.isInteger(response?.status))
    throw new Error(`Codex ${label} returned no HTTP status.`)
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Codex ${label} returned HTTP ${response.status}.`)
  }
  return response
}

function readToken(response, field, prefix = '') {
  let data
  try {
    data = JSON.parse(response.body.toString('utf8'))
  } catch {
    throw new Error('Codex credential exchange returned invalid JSON.')
  }
  const value = data?.[field]
  if (
    typeof value !== 'string' ||
    !value.startsWith(prefix) ||
    !BEARER_TOKEN.test(value.slice(prefix.length))
  ) {
    throw new Error('Codex credential exchange returned an invalid token.')
  }
  return value
}

async function mintBearer(store, request) {
  const body = Buffer.from(
    new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: store.oauth_client_id,
      refresh_token: store.oauth_refresh_token,
    }).toString(),
  )
  const token = await exchange(request, 'OAuth refresh', store.oauth_token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length },
    body,
  })
  const accessToken = readToken(token, 'access_token')
  const azure = await exchange(request, 'bearer exchange', store.bearer_endpoint, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  return readToken(azure, 'Authorization', 'Bearer ')
}

function readVarint(buffer, offset) {
  let value = 0n
  let shift = 0n
  while (offset < buffer.length && shift < 70n) {
    const byte = buffer[offset++]
    value |= BigInt(byte & 127) << shift
    if ((byte & 128) === 0) return { value, offset }
    shift += 7n
  }
  throw new Error('Invalid OTLP response varint')
}

function rejectedLogs(response) {
  const { body, headers } = response
  if (!body.length) return 0n
  if (headers?.['content-type']?.split(';')[0] === 'application/json') {
    const data = JSON.parse(body.toString('utf8'))
    return BigInt(
      data?.partialSuccess?.rejectedLogRecords ?? data?.partial_success?.rejected_log_records ?? 0,
    )
  }
  if (body[0] !== 10) throw new Error('Invalid OTLP response field')
  const length = readVarint(body, 1)
  if (length.value !== BigInt(body.length - length.offset))
    throw new Error('Invalid OTLP response length')
  let offset = length.offset
  let rejected = 0n
  while (offset < body.length) {
    const key = body[offset++]
    const field = readVarint(body, offset)
    if (key === 8) {
      rejected += field.value
      offset = field.offset
    } else if (key === 18 && field.value <= BigInt(body.length - field.offset)) {
      offset = field.offset + Number(field.value)
    } else {
      throw new Error('Invalid OTLP partial success field')
    }
  }
  return rejected
}

export async function sendCodexUsage(
  records,
  { store, request = requestEndpoint, onAcknowledged, deadline },
) {
  validateCodexEnrollment(store)
  if (records.length === 0) return 0
  const payloads = records.map((record) => {
    const envelope = codexUsageEnvelope(record, store.instance_id)
    if (!envelope) throw new Error('Invalid normalized Codex usage record.')
    return encodeExportLogsServiceRequest(envelope)
  })
  const boundedRequest =
    deadline === undefined
      ? request
      : (endpoint, options) => {
          const remaining = deadline - Date.now()
          if (remaining <= 0) throw new Error('Codex usage upload deadline passed.')
          return request(endpoint, { ...options, timeout: Math.min(TIMEOUT_MS, remaining) })
        }
  const authorization = await mintBearer(store, boundedRequest)
  for (const [index, body] of payloads.entries()) {
    const result = await exchange(boundedRequest, 'logs upload', store.logs_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-protobuf',
        'Content-Length': body.length,
        Authorization: authorization,
      },
      body,
    })
    let rejected
    try {
      rejected = rejectedLogs(result)
    } catch {
      throw new Error('Codex logs upload returned an invalid OTLP response.')
    }
    if (rejected !== 0n) throw new Error('Codex logs upload was partially rejected.')
    await onAcknowledged?.(records[index])
  }
  return payloads.length
}
