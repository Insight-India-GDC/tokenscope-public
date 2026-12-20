import { describe, expect, it } from 'vitest'
import { codexUsageEnvelope } from '../../../codex-plugin/scripts/codex-usage.mjs'
import { KV, encodeExportLogsServiceRequest } from '../../../plugin/scripts/otlp-logs.mjs'
import { decodeExportLogsServiceRequest } from '../../../tools/fake-azure-monitor/otlp-protobuf.js'

const instanceId = '9a1e0000-0000-4000-8000-000000000001'
const threadId = '9a1e0000-0000-4000-8000-000000000002'
const requestId = 'codex-' + 'a'.repeat(64)
const projectCodeHash = 'b'.repeat(64)
const observedAt = '2026-12-17T18:00:00.123456789Z'
const timeUnixNano = '1797530400123456789'
const previousObservedAt = '2026-12-17T17:59:00Z'
const record = {
  timeUnixNano,
  threadId,
  requestId,
  model: 'codex-acceptance-model',
  inputTokens: 12000,
  outputTokens: 600,
  cacheReadTokens: 4000,
  cacheWriteTokens: 7000,
  projectCodeHash,
  threadObservation: {
    previousObservedAt,
    usdMicros: 33181,
    costSource: 'native-usd',
    creditMicros: 1600,
  },
}

describe('Codex thread usage OTLP', () => {
  it('writes only the enrolled thread interval fields to protobuf', () => {
    const privateText = 'private-text-fixture'
    const envelope = codexUsageEnvelope(
      {
        ...record,
        prompt: privateText,
        email: privateText,
        userAccountId: privateText,
        cwd: privateText,
        workspaceHash: 'f'.repeat(64),
        threadObservation: {
          ...record.threadObservation,
          authMode: privateText,
          accountClass: 'personal',
        },
      },
      instanceId,
    )
    expect(envelope).not.toBeNull()
    const bytes = encodeExportLogsServiceRequest(envelope!)
    const [resource] = decodeExportLogsServiceRequest(bytes).resourceLogs
    expect(resource?.resource.attributes).toEqual([
      KV('tokenscope.instance_id', instanceId),
      KV('tool', 'codex'),
      KV('project.code_hash', projectCodeHash),
    ])
    const [log] = resource!.scopeLogs[0]!.logRecords
    expect(log?.timeUnixNano).toBe(timeUnixNano)
    expect(log?.attributes).toEqual([
      KV('event.name', 'api_request'),
      KV('session.id', threadId),
      KV('request_id', requestId),
      KV('model', record.model),
      KV('input_tokens', '12000', 'intValue'),
      KV('output_tokens', '600', 'intValue'),
      KV('cache_read_tokens', '4000', 'intValue'),
      KV('cache_creation_tokens', '7000', 'intValue'),
      KV('query_source', 'codex-thread-usage'),
      KV('tokenscope.codex.previous_observed_at', previousObservedAt),
      KV('tokenscope.codex.usd_micros', '33181', 'intValue'),
      KV('tokenscope.codex.cost_source', 'native-usd'),
      KV('tokenscope.codex.credit_micros', '1600', 'intValue'),
    ])
    expect(bytes.includes(privateText)).toBe(false)
    expect(bytes.includes('f'.repeat(64))).toBe(false)
  })

  it('keeps an explicit zero or a token-only interval distinguishable from missing telemetry', () => {
    const pricedZero = codexUsageEnvelope(
      {
        ...record,
        threadObservation: { previousObservedAt, costSource: 'estimated-usd', usdMicros: 0 },
      },
      instanceId,
    )
    const tokensOnly = codexUsageEnvelope(
      { ...record, threadObservation: { previousObservedAt } },
      instanceId,
    )
    expect(JSON.stringify(pricedZero)).toContain('tokenscope.codex.usd_micros')
    expect(JSON.stringify(pricedZero)).toContain('estimated-usd')
    expect(tokensOnly).not.toBeNull()
    expect(JSON.stringify(tokensOnly)).not.toContain('tokenscope.codex.usd_micros')
  })

  it('refuses missing or invalid intervals, incomplete USD, and malformed token data', () => {
    const invalid = [
      { ...record, threadObservation: undefined },
      { ...record, threadObservation: { previousObservedAt: observedAt } },
      { ...record, threadObservation: { previousObservedAt: 'not-a-timestamp' } },
      { ...record, threadObservation: { previousObservedAt, usdMicros: 100 } },
      { ...record, threadObservation: { previousObservedAt, costSource: 'estimated-usd' } },
      {
        ...record,
        threadObservation: { previousObservedAt, costSource: 'native-usd', usdMicros: -1 },
      },
      {
        ...record,
        threadObservation: { previousObservedAt, creditMicros: Number.MAX_SAFE_INTEGER + 1 },
      },
      { ...record, outputTokens: -1 },
      { ...record, requestId: 'untrusted request id' },
    ]
    for (const input of invalid) expect(codexUsageEnvelope(input, instanceId)).toBeNull()
    expect(codexUsageEnvelope(record, 'not-an-instance')).toBeNull()
  })
})
