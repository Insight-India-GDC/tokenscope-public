// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { KV, encodeExportLogsServiceRequest } from '../../../plugin/scripts/otlp-logs.mjs'
import { LocalCollectorReader } from '../../../server/azure/reader'

const instanceId = '9a1e0000-0000-4000-8000-000000000001'
const threadId = '9a1e0000-0000-4000-8000-000000000002'

it('preserves pre-existing Codex backfill provenance through the collector and reader', async () => {
  const collector = spawn(process.execPath, ['tools/fake-azure-monitor/server.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const exited = once(collector, 'exit')
  const lines = createInterface({ input: collector.stdout })
  try {
    const port = await Promise.race([
      once(lines, 'line').then(([line]) => /listening on :(\d+)$/.exec(line)?.[1]),
      exited.then(() => undefined),
    ])
    expect(port).toBeTruthy()
    const origin = `http://127.0.0.1:${port}`
    for (const backfill of [false, true]) {
      const envelope = {
        resourceLogs: [
          {
            resource: {
              attributes: [
                KV('tokenscope.instance_id', instanceId),
                KV('tool', 'codex'),
                ...(backfill ? [KV('tokenscope.backfill', 'true')] : []),
              ],
            },
            scopeLogs: [
              {
                scope: { name: 'tokenscope.codex' },
                logRecords: [
                  {
                    timeUnixNano: '1792195199123456789',
                    attributes: [
                      KV('event.name', 'api_request'),
                      KV('session.id', threadId),
                      KV('request_id', backfill ? 'historical' : 'live'),
                      KV('model', 'gpt-5.4'),
                      KV('input_tokens', '12', 'intValue'),
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const response = await fetch(`${origin}/v1/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-protobuf' },
        body: new Uint8Array(encodeExportLogsServiceRequest(envelope)),
      })
      expect(response.status).toBe(200)
      await response.body?.cancel()
    }
    const rows = await new LocalCollectorReader(origin).getSessionUsage(instanceId)
    expect(rows.map(({ tokens, backfill }) => [tokens, backfill])).toEqual([
      [12, undefined],
      [12, true],
    ])
  } finally {
    lines.close()
    collector.kill()
    await exited
  }
})
