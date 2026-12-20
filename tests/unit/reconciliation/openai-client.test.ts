// @vitest-environment node
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenAiShim } from '../../../tools/synthetic-openai-api/server.js'
import { createOpenAiWorkspaceClient } from '../../../server/reconciliation/openai/client'
import { verifyOpenAiWorkspace } from '../../../server/reconciliation/openai/verification'

const USD = '9a1e0000-0000-4000-8000-000000000002'
const CREDITS = '9a1e0000-0000-4000-8000-000000000001'
const start = new Date('2026-12-13T00:00:00Z')
const end = new Date('2026-12-16T00:00:00Z')
const servers: Server[] = []

async function fixture(options: Record<string, string> = {}) {
  const adminKey = randomUUID()
  const service = createOpenAiShim({
    OPENAI_SHIM_FIRST_DAY: '2026-12-13',
    OPENAI_SHIM_ADMIN_KEY: adminKey,
    ...options,
  })
  const port = await new Promise<number>((resolve, reject) => {
    service.once('error', reject)
    service.listen(0, '127.0.0.1', () => {
      const address = service.address()
      if (address && typeof address === 'object') resolve(address.port)
    })
  })
  servers.push(service)
  return { adminKey, baseUrl: `http://127.0.0.1:${port}`, pageSize: 1 }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
        }),
    ),
  )
})

describe('OpenAI workspace API client', () => {
  it('reads all paginated users and days with separate units and a separate workspace aggregate', async () => {
    const config = await fixture()
    const client = createOpenAiWorkspaceClient({ ...config, workspaceId: USD })
    const [rows, members, aggregate] = await Promise.all([
      client.readUsage(start, end),
      client.readMembers(),
      client.readUsage(start, end, { group: 'workspace' }),
    ])
    expect(members).toHaveLength(3)
    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatchObject({
      user_id: members[0]?.id,
      clients: [
        { client_id: 'CODEX_CLI', cost_usd: 0.25, credits: null, cached_text_input_tokens: 300 },
        { client_id: 'CHAT_WEB' },
      ],
    })
    expect(rows.at(-1)?.clients[0]?.cost_usd).toBe(0)
    expect(aggregate).toHaveLength(2)
    expect(aggregate.every((row) => row.user_id === null)).toBe(true)

    const credit = createOpenAiWorkspaceClient({ ...config, workspaceId: CREDITS })
    expect((await credit.readUsage(start, end))[0]?.clients[0]).toMatchObject({
      credits: 4,
      cost_usd: null,
      estimated_cost_usd: 0.25,
    })
  })

  it('reports denied scopes independently and rejects a partially available usage window', async () => {
    const memberKey = randomUUID()
    const config = await fixture({
      OPENAI_SHIM_MEMBER_KEY: memberKey,
      OPENAI_SHIM_USAGE_FAILURE: 'continuation',
    })
    const memberOnly = createOpenAiWorkspaceClient({
      ...config,
      adminKey: memberKey,
      workspaceId: USD,
    })
    await expect(memberOnly.readUsage(start, end)).rejects.toMatchObject({ status: 403 })
    await expect(memberOnly.readMembers()).resolves.toHaveLength(3)

    const client = createOpenAiWorkspaceClient({ ...config, workspaceId: USD })
    await expect(client.readUsage(start, end)).rejects.toMatchObject({ status: 500 })
  })

  it('verifies each admin scope and indicates when the deployment lacks a key', async () => {
    const usageKey = randomUUID()
    const config = await fixture({ OPENAI_SHIM_USAGE_KEY: usageKey })
    vi.stubEnv('NUXT_OPENAI_API_BASE', config.baseUrl)
    const observedAt = new Date('2026-12-14T08:00:00Z')
    await expect(verifyOpenAiWorkspace(USD, null, observedAt)).resolves.toEqual({
      usage: 'pending',
      members: 'pending',
    })
    await expect(verifyOpenAiWorkspace(USD, usageKey, observedAt)).resolves.toEqual({
      usage: 'verified',
      members: 'denied',
    })
    await expect(verifyOpenAiWorkspace(USD, config.adminKey, observedAt)).resolves.toEqual({
      usage: 'verified',
      members: 'verified',
    })
  })
})
