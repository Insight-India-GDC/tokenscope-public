// @vitest-environment node
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { sendCodexUsage } from '../../../codex-plugin/scripts/codex-emit.mjs'

const servers: Server[] = []
const instanceId = '9a1e0000-0000-4000-8000-000000000010'
const threadId = '9a1e0000-0000-4000-8000-000000000020'
const projectHash = createHash('sha256').update('fixture project').digest('hex')
const refreshToken = randomBytes(32).toString('base64url')
const accessToken = randomBytes(32).toString('base64url')
const azureToken = randomBytes(32).toString('base64url')
const privacyMarker = randomUUID()
const timeUnixNano = '1760000000000000000'

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  servers.push(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('expected a TCP address')
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()))
        }),
    ),
  )
})

function storeFor(origin: string) {
  return {
    version: 2,
    tool: 'codex',
    instance_id: instanceId,
    oauth_client_id: randomUUID(),
    oauth_refresh_token: refreshToken,
    oauth_token_endpoint: `${origin}/api/v1/oauth/token`,
    bearer_endpoint: `${origin}/api/v1/instances/${instanceId}/bearer`,
    logs_endpoint: `${origin}/logs`,
    logs_protocol: 'http/protobuf',
    otel_resource_attributes: `tokenscope.instance_id=${instanceId},tool=codex`,
  }
}

async function upstream(
  logReplies: Array<{ status: number; type?: string; body?: string | Buffer }>,
) {
  const requests: Array<{
    path?: string
    auth?: string
    contentType?: string
    length?: string
    body: Buffer
  }> = []
  let logs = 0
  const origin = await listen(
    createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push({
        path: req.url,
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        length: req.headers['content-length'],
        body: Buffer.concat(chunks),
      })
      if (req.url === '/api/v1/oauth/token')
        return res.end(JSON.stringify({ access_token: accessToken }))
      if (req.url === `/api/v1/instances/${instanceId}/bearer`)
        return res.end(JSON.stringify({ Authorization: `Bearer ${azureToken}` }))
      const reply = logReplies[logs++] ?? { status: 200 }
      res.statusCode = reply.status
      if (reply.status === 307) res.setHeader('Location', '/redirected')
      if (reply.type) res.setHeader('Content-Type', reply.type)
      return res.end(reply.body)
    }),
  )
  return { requests, store: storeFor(origin) }
}

const record = {
  timeUnixNano,
  threadId,
  model: 'gpt-5.6',
  requestId: `codex-${createHash('sha256').update('fixture request').digest('hex')}`,
  inputTokens: 90,
  outputTokens: 25,
  cacheReadTokens: 10,
  cacheWriteTokens: 0,
  projectCodeHash: projectHash,
  threadObservation: {
    previousObservedAt: '2025-10-09T08:52:00Z',
    usdMicros: 1250,
    costSource: 'native-usd',
  },
}

describe('Codex usage sender', () => {
  it('uses separate TokenScope and Azure credentials with a length-delimited rebuilt body', async () => {
    const { requests, store } = await upstream([{ status: 200 }])
    await expect(sendCodexUsage([{ ...record, prompt: privacyMarker }], { store })).resolves.toBe(1)
    expect(requests.map((req) => req.path)).toEqual([
      '/api/v1/oauth/token',
      `/api/v1/instances/${instanceId}/bearer`,
      '/logs',
    ])
    expect(new URLSearchParams(requests[0]!.body.toString()).get('refresh_token')).toBe(
      refreshToken,
    )
    expect(requests[1]!.auth).toBe(`Bearer ${accessToken}`)
    expect(requests[2]).toMatchObject({
      auth: `Bearer ${azureToken}`,
      contentType: 'application/x-protobuf',
      length: String(requests[2]!.body.length),
    })
    expect(requests[2]!.body.includes(record.requestId)).toBe(true)
    expect(requests[2]!.body.includes(projectHash)).toBe(true)
    expect(requests[2]!.body.includes(privacyMarker)).toBe(false)
  })

  it.each([
    { status: 307 },
    {
      status: 200,
      type: 'application/json',
      body: JSON.stringify({ partialSuccess: { rejectedLogRecords: '1' } }),
    },
    { status: 200, type: 'application/x-protobuf', body: Buffer.from([10, 2, 8, 1]) },
  ])('stops the batch on an upload that was not wholly accepted (%j)', async (reply) => {
    const { requests, store } = await upstream([reply])
    await expect(sendCodexUsage([record, record], { store })).rejects.toThrow(/Codex logs upload/)
    expect(requests.map((req) => req.path)).toEqual([
      '/api/v1/oauth/token',
      `/api/v1/instances/${instanceId}/bearer`,
      '/logs',
    ])
  })

  it('awaits checkpointing after each accepted upload and stops before acknowledging a failure', async () => {
    const { requests, store } = await upstream([{ status: 200 }, { status: 503 }])
    const acknowledged: string[] = []
    const records = [record, { ...record, requestId: `codex-${'a'.repeat(64)}` }]
    await expect(
      sendCodexUsage(records, {
        store,
        async onAcknowledged(accepted: typeof record) {
          await Promise.resolve()
          expect(requests.filter((request) => request.path === '/logs')).toHaveLength(1)
          acknowledged.push(accepted.requestId)
        },
      }),
    ).rejects.toThrow(/HTTP 503/)
    expect(acknowledged).toEqual([record.requestId])
    expect(requests.filter((request) => request.path === '/api/v1/oauth/token')).toHaveLength(1)
  })
})
