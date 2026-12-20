import { createHash } from 'node:crypto'
import { KV } from '../../plugin/scripts/otlp-logs.mjs'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const REQUEST_ID = /^codex-[0-9a-f]{64}$/
const SHA256 = /^[0-9a-f]{64}$/
const MAX_UINT64 = 18446744073709551615n
const THREAD_COST_SOURCES = new Set(['native-usd', 'estimated-usd'])

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)

function nanos(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value)
  if (typeof value === 'string' && /^\d{1,20}$/.test(value)) value = BigInt(value)
  return typeof value === 'bigint' && value > 0n && value <= MAX_UINT64 ? String(value) : null
}

export function timestampNanos(timestamp) {
  if (typeof timestamp !== 'string') return null
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
    timestamp,
  )
  if (!parts) return null
  const date = Date.parse(parts[1] + parts[3])
  const calendar = new Date(parts[1] + 'Z')
  if (
    !Number.isFinite(date) ||
    Number.isNaN(calendar.valueOf()) ||
    calendar.toISOString().slice(0, 19) !== parts[1] ||
    date < 0
  )
    return null
  return BigInt(date) * 1_000_000n + BigInt((parts[2] ?? '').padEnd(9, '0'))
}

function tokenCount(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function buildCodexUsageRecord(fields) {
  if (!fields) return null
  const {
    threadId,
    model,
    sourceId,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    projectCodeHash,
  } = fields
  const timeUnixNano = nanos(fields.timeUnixNano)
  const input = tokenCount(fields.inputTokens)
  const output = tokenCount(fields.outputTokens)
  const reads = tokenCount(cacheReadTokens)
  const writes = tokenCount(cacheWriteTokens)
  if (!timeUnixNano || !matches(UUID, threadId) || !matches(MODEL, model)) return null
  if (input === null || output === null || reads === null || writes === null) return null
  const uncached = input - reads - writes
  if (uncached < 0) return null

  if (!matches(SHA256, sourceId)) return null
  const requestId = `codex-${createHash('sha256').update(JSON.stringify([threadId, sourceId])).digest('hex')}`
  return {
    timeUnixNano,
    threadId,
    model,
    requestId,
    inputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: reads,
    cacheWriteTokens: writes,
    ...(matches(SHA256, projectCodeHash) ? { projectCodeHash } : {}),
  }
}

function threadFields(record, timeUnixNano) {
  const observation = record.threadObservation
  if (!observation) return null
  const { previousObservedAt, usdMicros, costSource, creditMicros, pricingHeld } = observation
  const previous = timestampNanos(previousObservedAt)
  if (
    previous === null ||
    previous >= BigInt(timeUnixNano) ||
    (pricingHeld !== undefined && (pricingHeld !== true || usdMicros !== undefined)) ||
    ((usdMicros !== undefined || costSource !== undefined) &&
      (!Number.isSafeInteger(usdMicros) ||
        usdMicros < 0 ||
        !THREAD_COST_SOURCES.has(costSource))) ||
    (creditMicros !== undefined && (!Number.isSafeInteger(creditMicros) || creditMicros < 0))
  ) {
    return null
  }
  return [
    KV('query_source', 'codex-thread-usage'),
    KV('tokenscope.codex.previous_observed_at', previousObservedAt),
    ...(pricingHeld ? [KV('tokenscope.codex.cost_source', 'overlap-held')] : []),
    ...(usdMicros === undefined
      ? []
      : [
          KV('tokenscope.codex.usd_micros', String(usdMicros), 'intValue'),
          KV('tokenscope.codex.cost_source', costSource),
        ]),
    ...(creditMicros === undefined
      ? []
      : [KV('tokenscope.codex.credit_micros', String(creditMicros), 'intValue')]),
  ]
}

export function codexUsageEnvelope(record, instanceId) {
  if (!record || !matches(UUID, instanceId)) return null
  const { threadId, model, requestId, projectCodeHash } = record
  if (!matches(UUID, threadId) || !matches(MODEL, model) || !matches(REQUEST_ID, requestId))
    return null
  const timeUnixNano = nanos(record.timeUnixNano)
  if (!timeUnixNano) return null
  const additionalFields = threadFields(record, timeUnixNano)
  if (!additionalFields) return null

  const tokens = [
    ['input_tokens', tokenCount(record.inputTokens)],
    ['output_tokens', tokenCount(record.outputTokens)],
    ['cache_read_tokens', tokenCount(record.cacheReadTokens)],
    ['cache_creation_tokens', tokenCount(record.cacheWriteTokens)],
  ]
  if (tokens.some(([, count]) => count === null)) return null
  const resourceAttributes = [KV('tokenscope.instance_id', instanceId), KV('tool', 'codex')]
  if (matches(SHA256, projectCodeHash))
    resourceAttributes.push(KV('project.code_hash', projectCodeHash))

  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes },
        scopeLogs: [
          {
            scope: { name: 'tokenscope.codex' },
            logRecords: [
              {
                timeUnixNano,
                body: { stringValue: 'api_request' },
                attributes: [
                  KV('event.name', 'api_request'),
                  KV('session.id', threadId),
                  KV('request_id', requestId),
                  KV('model', model),
                  ...tokens.map(([key, count]) => KV(key, String(count), 'intValue')),
                  ...additionalFields,
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}
