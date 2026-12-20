// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexRedeem } from '../../../codex-plugin/scripts/codex-redeem.mjs'

let home: string
let server: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokenscope-codex-redeem-'))
  mkdirSync(join(home, '.tokenscope'))
})

afterEach(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server?.close((err) => (err ? reject(err) : resolve())),
    )
  server = undefined
  rmSync(home, { recursive: true, force: true })
})

const handoff = () => randomBytes(32).toString('base64url')

async function fixture({ mismatchedOrigin = false, status = 200, malformed = false } = {}) {
  const instance = randomUUID()
  const token = handoff()
  const client = randomUUID()
  const requests: Array<{ path: string | undefined; method: string | undefined; body: string }> = []
  server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({
      path: req.url,
      method: req.method,
      body: Buffer.concat(chunks).toString('utf8'),
    })
    const credentialOrigin = mismatchedOrigin ? 'https://other.example.com' : origin
    if (status === 307) res.setHeader('Location', `${origin}/would-leak`)
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json')
    res.end(
      malformed
        ? `bad JSON ${token}`
        : JSON.stringify({
            tool: 'codex',
            instance_id: instance,
            bearer_endpoint: `${credentialOrigin}/api/v1/instances/${instance}/bearer`,
            oauth_token_endpoint: `${credentialOrigin}/api/v1/oauth/token`,
            oauth_refresh_token: token,
            oauth_client_id: client,
            telemetry: {
              codex: {
                TOKENSCOPE_LOGS_ENDPOINT: 'https://logs.example.com/v1/logs',
                TOKENSCOPE_LOGS_PROTOCOL: 'http/protobuf',
                OTEL_RESOURCE_ATTRIBUTES: `tokenscope.instance_id=${instance},tool=codex`,
              },
            },
          }),
    )
  })
  const bound = server
  await new Promise<void>((resolve, reject) => {
    bound.once('error', reject)
    bound.listen(0, '127.0.0.1', resolve)
  })
  const address = bound.address()
  if (!address || typeof address === 'string')
    throw new Error('expected an ephemeral loopback port')
  const origin = `http://127.0.0.1:${address.port}`
  return { origin, token, instance, client, requests }
}

describe('Codex local credential setup', () => {
  it('redeems at the operator-pinned origin, keeps companion stores intact and reports only local identity', async () => {
    const { origin, token, instance, client, requests } = await fixture()
    const dir = join(home, '.tokenscope')
    writeFileSync(join(dir, 'codex-server-url'), `${origin}\n`, { mode: 0o600 })
    for (const tool of ['claude-code', 'copilot-cli'])
      writeFileSync(join(dir, `config.${tool}.json`), '{}')
    expect(await codexRedeem(['--status'], home)).toEqual({
      tool: 'codex',
      enrolled: false,
      reason: 'no-enrolment',
    })
    const code = handoff()
    const expectedStatus = {
      tool: 'codex',
      enrolled: true,
      instance_id: instance,
      bearer_host: new URL(origin).host,
    }
    expect(await codexRedeem(['--handoff-code', code], home)).toEqual(expectedStatus)
    expect(await codexRedeem(['--status'], home)).toEqual(expectedStatus)
    expect(requests).toEqual([
      {
        path: '/api/v1/setup/redeem',
        method: 'POST',
        body: JSON.stringify({ handoff_code: code }),
      },
    ])
    const path = join(dir, 'config.codex.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      tool: 'codex',
      oauth_refresh_token: token,
      oauth_client_id: client,
      logs_protocol: 'http/protobuf',
    })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    for (const tool of ['claude-code', 'copilot-cli'])
      expect(readFileSync(join(dir, `config.${tool}.json`), 'utf8')).toBe('{}')
  })

  it('does not replace an existing credential when the bundle addresses another origin', async () => {
    const { origin } = await fixture({ mismatchedOrigin: true })
    const path = join(home, '.tokenscope', 'config.codex.json')
    writeFileSync(path, '{}')
    await expect(
      codexRedeem(['--handoff-code', handoff(), '--api-base', origin], home),
    ).rejects.toThrow(/redeem origin/)
    expect(readFileSync(path, 'utf8')).toBe('{}')
    expect(await codexRedeem(['--status'], home)).toEqual({
      tool: 'codex',
      enrolled: false,
      reason: 'invalid-enrolment',
    })
  })

  it('requires a trusted pin for a non-loopback origin', async () => {
    await expect(
      codexRedeem(['--handoff-code', handoff(), '--api-base', 'https://other.example.com'], home),
    ).rejects.toThrow(/not an origin this device recognises/)
  })

  it('does not forward the handoff across an HTTP redirect', async () => {
    const { origin, requests } = await fixture({ status: 307 })
    await expect(
      codexRedeem(['--handoff-code', handoff(), '--api-base', origin], home),
    ).rejects.toThrow(/redeem endpoint/)
    expect(requests.map((request) => request.path)).toEqual(['/api/v1/setup/redeem'])
  })

  it.each([{ status: 401 }, { malformed: true }])(
    'uses fixed diagnostics for unsuccessful or malformed responses (%j)',
    async (options) => {
      const { origin, token } = await fixture(options)
      const error = await codexRedeem(
        ['--handoff-code', handoff(), '--api-base', origin],
        home,
      ).catch((err) => err)
      expect(error).toBeInstanceOf(Error)
      expect(error.message).not.toContain(token)
    },
  )
})
