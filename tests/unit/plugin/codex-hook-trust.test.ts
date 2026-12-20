// @vitest-environment node
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it } from 'vitest'
import { codexCutoverConfig } from '../../../codex-plugin/scripts/codex-cutover-config.mjs'
import { readCodexHooks, summarizeHooks } from '../../../codex-plugin/scripts/codex-hook-trust.mjs'
import { normalizeThreadSource } from '../../../codex-plugin/scripts/codex-thread-source.mjs'

const cutover = '9a1e0000-0000-4000-8000-000000000003'
const otherCutover = '9a1e0000-0000-4000-8000-000000000007'
const helper = '/opt/token scope/codex-thread-sync.mjs'
const hook = (eventName: string, flag: string, trustStatus: string, extra = {}) => ({
  key: `/home/u/.codex/config.toml:${eventName}:0:0`,
  eventName,
  source: 'user',
  command: `'/usr/bin/node' '${helper}' ${flag} --cutover ${cutover} --codex '/usr/bin/codex'`,
  trustStatus,
  ...extra,
})

describe('Codex hook trust summary', () => {
  it('reports each TokenScope hook by its own trust, and a missing or disabled one as such', () => {
    const summary = summarizeHooks([
      hook('sessionStart', '--baseline', 'untrusted'),
      hook('stop', '--observe', 'modified'),
      hook('subagentStart', '--baseline-child', 'trusted', { enabled: false }),
      { ...hook('subagentStop', '--observe-child', 'trusted'), command: 'echo unrelated' },
    ], cutover)
    expect(summary).toEqual({
      events: {
        sessionStart: 'untrusted',
        stop: 'modified',
        subagentStart: 'disabled',
        subagentStop: 'missing',
      },
    })
  })

  it('does not count a hook written for another cutover', () => {
    const stale = { ...hook('stop', '--observe', 'trusted'), command: hook('stop', '--observe', 'trusted').command.replace(cutover, otherCutover) }
    expect(summarizeHooks([stale], cutover)).toMatchObject({ events: { stop: 'missing' }, otherCutover: 1 })
  })

  it('refuses a Codex path that would be looked up on PATH', async () => {
    expect(await readCodexHooks('codex', { cutover })).toEqual({ reason: 'codex-path-invalid' })
  })
})

// why(provider): the attribution path depends on App Server facts that unit fakes cannot certify; run with CODEX_BIN=/absolute/path/to/codex (no sign-in needed).
describe.skipIf(!process.env.CODEX_BIN)('Codex App Server contract', () => {
  const codex = process.env.CODEX_BIN!

  it('lists the cutover hooks as needing approval until the user trusts them', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ts-codex-contract-'))
    try {
      await writeFile(join(home, 'config.toml'), codexCutoverConfig({
        node: process.execPath, helper, codex, cutover, os: 'linux',
      }))
      const previous = process.env.CODEX_HOME
      process.env.CODEX_HOME = home
      try {
        expect(await readCodexHooks(codex, { home, cutover })).toEqual({
          events: {
            sessionStart: 'untrusted',
            stop: 'untrusted',
            subagentStart: 'untrusted',
            subagentStop: 'untrusted',
          },
        })
      } finally {
        if (previous === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = previous
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)

  it('labels an App Server thread vscode and gives the fields attribution reads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ts-codex-contract-'))
    const child = spawn(codex, ['app-server', '--listen', 'stdio://'], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    try {
      const replies = new Map<number, (message: Record<string, unknown>) => void>()
      createInterface({ input: child.stdout }).on('line', (line) => {
        const message = JSON.parse(line)
        replies.get(message.id)?.(message)
      })
      let id = 0
      const call = (method: string, params: unknown) => new Promise<{ result: { thread: Record<string, unknown> & { id: string } } }>((resolve) => {
        replies.set(++id, resolve)
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
      await call('initialize', { clientInfo: { name: 'tokenscope-contract', version: '1' }, capabilities: { experimentalApi: true } })
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
      const { result } = await call('thread/start', { cwd: home })
      const thread = result.thread
      expect(thread).toMatchObject({ source: 'vscode', forkedFromId: null, parentThreadId: null })
      expect(typeof thread.createdAt).toBe('number')
      const personal = { userId: 'user_contract', account: { type: 'chatgpt', planType: 'plus' } }
      const verified = normalizeThreadSource({
        threadId: thread.id,
        account: personal,
        finalAccount: personal,
        thread,
        usage: { threadId: thread.id, groups: [], estimatedUsageCreditsMicros: 0, nativeUsageUsdMicros: null, estimatedUsageUsdMicros: null },
      })
      expect(verified).toMatchObject({ noFork: true, snapshot: expect.any(Object) })
    } finally {
      child.kill()
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)
})
