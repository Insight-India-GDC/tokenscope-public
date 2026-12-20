// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createToolEventFeed, handleToolEvent, loadState, withSessionLock, mapCopilotToolEvent, releaseOffStopForSession, repoNameFromRemote } from '../../../plugin/scripts/work-feed.mjs'
import { BEARER, INSTANCE, OFF, ON, SESSION, bodies, gitRunner, makeDir, noGh, okFetch, writeCredential, writeSettings } from './helpers/work-harness'
import { writeSettingsCache } from '../../../plugin/scripts/work-client.mjs'
import { parseRepoRef } from '../../../plugin/scripts/repo-fingerprint.mjs'

const WIDGETS_FP = parseRepoRef('git@github.com:Org/Widgets.git')!.fingerprint

let dir: string
beforeEach(() => {
  dir = makeDir()
  writeCredential(dir)
  writeSettings(dir, 'claude-code', ON)
})

const ENV = { TOKENSCOPE_BEARER_ENDPOINT: BEARER }
const base = (extra: Record<string, unknown>) => ({ tool: 'claude-code', sessionId: SESSION, cwd: '/work/widgets', dir, env: ENV, runGh: noGh, ...extra })

describe('repo name', () => {
  it.each([
    ['git@github.com:Org/Widgets.git', 'widgets'],
    ['https://github.com/Org/TokenScope.git', 'tokenscope'],
    ['https://github.com/Org/tool/', 'tool'],
    ['', null],
  ])('%s', (url, name) => expect(repoNameFromRemote(url)).toBe(name))
})

describe('handleToolEvent', () => {
  it('the acceptance case: feat/1566-x then running tests posts a detection Testing stretch, no model', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const r = await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl, run: git.run }))
    expect(r.sent).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`https://ts.example.com/api/v1/instances/${INSTANCE}/work`)
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(calls[0].init.redirect).toBe('error')
    expect(bodies(calls)).toEqual([
      { session_id: SESSION, activity: 'Testing', work_item: 'widgets#1566', use_case: 'running tests', source: 'detection', repo: WIDGETS_FP, from: expect.any(String) },
    ])
  })

  it('a fix: commit on fix/1570-x posts Development / bug fix on <repo>#1570', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'fix/1570-x', subject: 'fix: stop it', files: ['src/a.ts'] })
    await handleToolEvent(base({ kind: 'command', command: 'git add -A && git commit -m "fix: stop it"', fetchImpl, run: git.run }))
    expect(bodies(calls)[0]).toMatchObject({ activity: 'Development', work_item: 'widgets#1570', use_case: 'bug fix', source: 'detection' })
  })

  it('reads the commit only for a commit command, and never a diff', async () => {
    const { fetchImpl } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))
    const verbs = git.calls.map((c) => c[0])
    expect(verbs).not.toContain('log')
    expect(verbs).not.toContain('diff')
    expect(verbs).not.toContain('show')
    expect(git.calls.flat().join(' ')).not.toMatch(/--patch|-p\b|--stat/)
  })

  it('sends nothing when the stretch has not changed', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))
    await handleToolEvent(base({ kind: 'edit', fetchImpl, run: git.run }))
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))
    expect(calls).toHaveLength(1)
  })

  it('does nothing at all when detection is off', async () => {
    writeSettings(dir, 'claude-code', OFF)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const r = await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl, run: git.run }))
    expect(r).toEqual({ sent: false, reason: 'detection-off' })
    expect(calls).toHaveLength(0)
    expect(git.calls).toHaveLength(0)
    expect(existsSync(join(dir, 'work-detect'))).toBe(false)
  })

  it('does nothing when no settings have been fetched yet', async () => {
    const empty = makeDir()
    const { fetchImpl, calls } = okFetch()
    const r = await handleToolEvent({ ...base({ kind: 'command', command: 'npm test', fetchImpl }), dir: empty })
    expect(r.reason).toBe('detection-off')
    expect(calls).toHaveLength(0)
  })

  it('fails open when the server is down, and holds off for a minute', async () => {
    let n = 0
    const fetchImpl = (async () => {
      n += 1
      throw new Error('down')
    }) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    const r1 = await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl, run: git.run, now: 1_000 }))
    expect(r1).toEqual({ sent: false, reason: 'fetch-failed' })
    const r2 = await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', fetchImpl, run: git.run, now: 2_000 }))
    expect(r2.reason).toBe('holding')
    expect(n).toBe(1)
    const ok = okFetch()
    const r3 = await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', fetchImpl: ok.fetchImpl, run: git.run, now: 70_000 }))
    expect(r3.sent).toBe(true)
    expect(bodies(ok.calls).map((b: { activity: string }) => b.activity)).toEqual(['Testing', 'Review'])
    expect(bodies(ok.calls).map((b: { from: string }) => b.from)).toEqual([new Date(1_000).toISOString(), new Date(2_000).toISOString()])
  })

  it('a server error or a 400 never throws', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    const bad = (async () => new Response(JSON.stringify({ detail: 'unknown use case' }), { status: 400 })) as unknown as typeof fetch
    await expect(handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl: bad, run: git.run }))).resolves.toMatchObject({ sent: false, reason: 'http-400' })
  })

  it('stops for the session after overruled, and keeps stopped on later events', async () => {
    const ok = okFetch({ applied: false, reason: 'overruled', current_source: 'person' })
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl: ok.fetchImpl, run: git.run }))
    const r = await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', fetchImpl: ok.fetchImpl, run: git.run }))
    expect(r.reason).toBe('stopped-overruled')
    expect(ok.calls).toHaveLength(1)
    await releaseOffStopForSession(dir, SESSION)
    expect(loadState(dir, SESSION).engine.stop).toBe('overruled')
  })

  it.each(['source-off', 'opted-out'])('%s stops until the next session start', async (reason) => {
    const ok = okFetch({ applied: false, reason })
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl: ok.fetchImpl, run: git.run }))
    expect((await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', fetchImpl: ok.fetchImpl, run: git.run }))).reason).toBe('stopped-off')
    await releaseOffStopForSession(dir, SESSION)
    const again = await handleToolEvent(base({ kind: 'command', command: 'gh pr review 1', fetchImpl: ok.fetchImpl, run: git.run }))
    expect(again.reason).not.toBe('stopped-off')
    expect(ok.calls.length).toBe(2)
  })

  it('an off stop ends on the next event once the settings were checked after it and say detection is on', async () => {
    const refused = okFetch({ applied: false, reason: 'opted-out' })
    const git = gitRunner({ branch: 'feat/1566-x' })
    const t0 = Date.now()
    await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl: refused.fetchImpl, run: git.run, now: t0 }))
    expect((await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: refused.fetchImpl, run: git.run, now: t0 + 10 }))).reason).toBe('stopped-off')
    writeSettingsCache(dir, 'claude-code', { assistant: OFF, detection: ON }, INSTANCE, t0 + 1_000)
    const ok = okFetch()
    const r = await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: ok.fetchImpl, run: git.run, now: t0 + 2_000 }))
    expect(r.reason).not.toBe('stopped-off')
    expect(ok.calls).toHaveLength(1)
  })

  it('uses the folder name when there is no remote', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/7-x', remote: null })
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))
    expect(bodies(calls)[0].work_item).toBe('some-folder#7')
  })

  it('outside a git repository still labels the work, with no work item and no repo', async () => {
    const { fetchImpl, calls } = okFetch()
    const run = () => {
      throw new Error('not a repo')
    }
    await handleToolEvent(base({ kind: 'command', command: 'npm test', fetchImpl, run }))
    expect(calls).toHaveLength(1)
    const [body] = bodies(calls)
    expect(body.activity).toBe('Testing')
    expect(body.work_item).toBeUndefined()
    expect(body.repo).toBeUndefined()
  })

  it('keeps one small state file per session and prunes old ones', async () => {
    const { fetchImpl } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    for (let i = 0; i < 70; i++) {
      const sid = `9a1e0000-0000-4000-8000-${String(i).padStart(12, '0')}`
      await handleToolEvent(base({ sessionId: sid, kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))
    }
    const files = readdirSync(join(dir, 'work-detect'))
    expect(files.length).toBeLessThanOrEqual(61)
    expect(files.every((f) => f.endsWith('.json'))).toBe(true)
    expect(statSync(join(dir, 'work-detect', files[0])).size).toBeLessThan(2000)
  })

  it('never prunes a state that still holds undelivered stretches', async () => {
    const down = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    for (let i = 0; i < 70; i++) {
      const sid = `9a1e0000-0000-4000-8000-${String(i).padStart(12, '0')}`
      await handleToolEvent(base({ sessionId: sid, kind: 'command', command: 'npm test', fetchImpl: down, run: git.run }))
    }
    const files = readdirSync(join(dir, 'work-detect')).filter((f) => f.endsWith('.json'))
    expect(files).toHaveLength(70)
    expect(files.every((f) => loadState(dir, f.slice(0, -'.json'.length)).outbox.length > 0)).toBe(true)
  })

  it('prunes an undelivered state once recovery no longer looks at it, and never one whose session holds its lock', async () => {
    const down = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    const sid = (i: number) => `9a1e0000-0000-4000-8000-${String(i).padStart(12, '0')}`
    const folder = join(dir, 'work-detect')
    for (let i = 0; i < 62; i++) await handleToolEvent(base({ sessionId: sid(i), kind: 'command', command: 'npm test', fetchImpl: down, run: git.run }))
    const old = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000
    utimesSync(join(folder, `${sid(0)}.json`), old, old)
    utimesSync(join(folder, `${sid(1)}.json`), old, old)
    mkdirSync(join(folder, `${sid(1)}.json.lock`))
    await handleToolEvent(base({ sessionId: sid(99), kind: 'command', command: 'npm test', fetchImpl: down, run: git.run }))
    expect(existsSync(join(folder, `${sid(0)}.json`))).toBe(false)
    expect(existsSync(join(folder, `${sid(1)}.json`))).toBe(true)
  })

  it('two events of one session at once are handled one after the other, so the second sees the first', async () => {
    const calls: unknown[] = []
    const slowFetch = (async (_url: string, init: RequestInit) => {
      calls.push(init.body)
      await new Promise((r) => setTimeout(r, 150))
      return new Response(JSON.stringify({ applied: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    const [a, b] = await Promise.all([
      handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: slowFetch, run: git.run })),
      handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: slowFetch, run: git.run })),
    ])
    expect([a.sent, b.sent].sort()).toEqual([false, true])
    expect(calls).toHaveLength(1)
    expect(readdirSync(join(dir, 'work-detect')).filter((f) => f.endsWith('.lock'))).toEqual([])
  })

  it('a lock left by a dead holder goes stale and the event still runs', async () => {
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const lock = join(dir, 'work-detect', `${SESSION}.json.lock`)
    mkdirSync(lock, { recursive: true })
    const old = new Date(Date.now() - 120_000)
    utimesSync(lock, old, old)
    expect((await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl, run: git.run }))).sent).toBe(true)
    expect(calls).toHaveLength(1)
    expect(existsSync(lock)).toBe(false)
  })

  it('a holder whose lock was taken from it leaves the new holder lock in place', async () => {
    const lock = join(dir, 'work-detect', `${SESSION}.json.lock`)
    await withSessionLock(dir, SESSION, async () => {
      rmSync(lock, { recursive: true, force: true })
      mkdirSync(lock)
      writeFileSync(join(lock, 'owner'), 'someone-else')
      writeFileSync(join(lock, 'theirs'), '')
    })
    expect(existsSync(join(lock, 'theirs'))).toBe(true)
  })

  it('a refused stretch keeps the last stored item, so leaving it is still sent once detection is back', async () => {
    const git = gitRunner({ branch: 'feat/1566-x' })
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: okFetch().fetchImpl, run: git.run }))
    const stored = loadState(dir, SESSION).engine.key
    const refusedFetch = okFetch({ applied: false, reason: 'opted-out' })
    await handleToolEvent(base({ kind: 'command', command: 'npm run build', fetchImpl: refusedFetch.fetchImpl, run: gitRunner({ branch: 'feat/1567-y' }).run }))
    const after = loadState(dir, SESSION).engine
    expect(after.stop).toBe('off')
    expect(after.key).toBe(stored)
  })
})

describe('the Copilot event feed', () => {
  const start = (toolCallId: string, data: Record<string, unknown>) => ({ type: 'tool.execution_start', data: { toolCallId, ...data } })
  const complete = (toolCallId: string, success = true) => ({ type: 'tool.execution_complete', data: { toolCallId, success } })

  it('maps a shell start and its completion, and ignores unknown shapes', () => {
    const pending = new Map()
    expect(mapCopilotToolEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm test' } }), pending)).toBeNull()
    expect(mapCopilotToolEvent(complete('t1', false), pending)).toEqual({ kind: 'command', command: 'npm test', failed: true, toolName: 'bash', path: null, from: null })
    expect(pending.size).toBe(0)
    expect(mapCopilotToolEvent(start('t2', { toolName: 'edit', arguments: { path: '/a' } }), pending)).toBeNull()
    expect(mapCopilotToolEvent(complete('t2'), pending)).toEqual({ kind: 'edit', command: null, failed: false, toolName: 'edit', path: '/a', from: null })
    expect(mapCopilotToolEvent(start('t3', { toolName: 'view', arguments: { path: '/a' } }), pending)).toBeNull()
    expect(mapCopilotToolEvent(complete('t3'), pending)).toMatchObject({ kind: 'read', path: '/a' })
    expect(mapCopilotToolEvent(start('t4', { toolName: 'github-get_issue', arguments: {} }), pending)).toBeNull()
    expect(mapCopilotToolEvent(complete('t4'), pending)).toMatchObject({ kind: 'other' })
    expect(mapCopilotToolEvent(start('t5', { toolName: 'report_intent', arguments: {} }), pending)).toBeNull()
    expect(mapCopilotToolEvent(complete('t5'), pending)).toBeNull()
    expect(mapCopilotToolEvent({ type: 'tool.execution_start', data: 'weird' }, pending)).toBeNull()
    expect(mapCopilotToolEvent({ type: 'tool.execution_complete', data: {} }, pending)).toBeNull()
    expect(mapCopilotToolEvent({ type: 'tool.execution_start' }, pending)).toBeNull()
  })

  it('bounds the pending starts', () => {
    const pending = new Map()
    for (let i = 0; i < 200; i++) mapCopilotToolEvent(start(`t${i}`, { toolName: 'bash', arguments: { command: 'npm run build' } }), pending)
    expect(pending.size).toBeLessThanOrEqual(50)
  })

  it('feeds shell events into the engine with the Copilot credential and the same cache', async () => {
    const cdir = makeDir()
    writeCredential(cdir, 'copilot-cli')
    writeSettings(cdir, 'copilot-cli', ON)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const handler = (args: Record<string, unknown>) => handleToolEvent({ ...args, run: git.run, runGh: noGh } as never)
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir: cdir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', fetchImpl, handler })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm test' } }))
    feed.onEvent(complete('t1', true))
    feed.onEvent({ type: 'assistant.usage', data: {} })
    feed.onEvent(null as never)
    await feed.idle()
    expect(bodies(calls)).toEqual([
      { session_id: SESSION, activity: 'Testing', work_item: 'widgets#1566', use_case: 'running tests', source: 'detection', repo: WIDGETS_FP, from: expect.any(String) },
    ])
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
  })

  it('feeds parallel calls in the order they were issued, not the order they finished', async () => {
    const seen: string[] = []
    const handler = async (args: Record<string, unknown>) => {
      seen.push(String(args.command ?? args.kind))
    }
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', handler })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm test' } }))
    feed.onEvent(start('t2', { toolName: 'bash', arguments: { command: 'npm run lint' } }))
    feed.onEvent(start('t3', { toolName: 'bash', arguments: { command: 'git status' } }))
    feed.onEvent(complete('t3'))
    feed.onEvent(complete('t1'))
    await feed.idle()
    expect(seen).toEqual(['npm test'])
    feed.onEvent(complete('t2'))
    await feed.idle()
    expect(seen).toEqual(['npm test', 'npm run lint', 'git status'])
  })

  it('a call that never finishes stops holding the others when the session ends', async () => {
    const seen: string[] = []
    const handler = async (args: Record<string, unknown>) => {
      seen.push(String(args.command))
    }
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', handler, ender: async () => {} })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm run dev' } }))
    feed.onEvent(start('t2', { toolName: 'bash', arguments: { command: 'npm test' } }))
    feed.onEvent(complete('t2'))
    await feed.idle()
    expect(seen).toEqual([])
    await feed.end()
    expect(seen).toEqual(['npm test'])
  })

  it('a call that runs on stops holding the others after a minute', async () => {
    const seen: string[] = []
    let clock = 0
    const handler = async (args: Record<string, unknown>) => {
      seen.push(String(args.command))
    }
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', handler, now: () => clock })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm run dev' } }))
    feed.onEvent(start('t2', { toolName: 'bash', arguments: { command: 'npm test' } }))
    feed.onEvent(complete('t2'))
    await feed.idle()
    expect(seen).toEqual([])
    clock = 61_000
    feed.onEvent(start('t3', { toolName: 'bash', arguments: { command: 'npm run lint' } }))
    feed.onEvent(complete('t3'))
    await feed.idle()
    expect(seen).toEqual(['npm test', 'npm run lint'])
    feed.onEvent(complete('t1'))
    await feed.idle()
    expect(seen).toEqual(['npm test', 'npm run lint'])
  })

  it('a long call that holds nothing back keeps its place and is fed when it finishes', async () => {
    const seen: string[] = []
    let clock = 0
    const handler = async (args: Record<string, unknown>) => {
      seen.push(String(args.command))
    }
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', handler, now: () => clock })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm test' } }))
    clock = 90_000
    feed.onEvent(start('t2', { toolName: 'bash', arguments: { command: 'npm run lint' } }))
    feed.onEvent(complete('t1'))
    feed.onEvent(complete('t2'))
    await feed.idle()
    expect(seen).toEqual(['npm test', 'npm run lint'])
  })

  it('releases a backlog of more than twenty held calls whole', async () => {
    const seen: string[] = []
    const handler = async (args: Record<string, unknown>) => {
      seen.push(String(args.command))
    }
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', handler })
    feed.onEvent(start('slow', { toolName: 'bash', arguments: { command: 'npm run build' } }))
    for (let i = 0; i < 25; i++) feed.onEvent(start(`t${i}`, { toolName: 'bash', arguments: { command: `npm test ${i}` } }))
    for (let i = 0; i < 25; i++) feed.onEvent(complete(`t${i}`))
    feed.onEvent(complete('slow'))
    await feed.idle()
    expect(seen).toHaveLength(26)
  })

  it('sends nothing when detection is off for the Copilot device', async () => {
    const cdir = makeDir()
    writeCredential(cdir, 'copilot-cli')
    writeSettings(cdir, 'copilot-cli', OFF)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const handler = (args: Record<string, unknown>) => handleToolEvent({ ...args, run: git.run, runGh: noGh } as never)
    const feed = createToolEventFeed({ tool: 'copilot-cli', dir: cdir, getSessionId: () => SESSION, getCwd: () => '/work/widgets', fetchImpl, handler })
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm test' } }))
    feed.onEvent(complete('t1'))
    await feed.idle()
    expect(calls).toHaveLength(0)
  })

  it('never throws out of the event handler, and start() caches the server settings', async () => {
    const cdir = makeDir()
    writeCredential(cdir, 'copilot-cli')
    const reply = { assistant: { org_on: false, opted_out: false, effective: false }, detection: ON }
    const { fetchImpl, calls } = okFetch(reply)
    const logs: string[] = []
    const feed = createToolEventFeed({
      tool: 'copilot-cli',
      dir: cdir,
      getSessionId: () => SESSION,
      getCwd: () => '/x',
      fetchImpl,
      log: (m: string) => logs.push(m),
      handler: async () => {
        throw new Error('boom')
      },
    })
    const cache = await feed.start()
    expect(calls[0].url).toBe(`https://ts.example.com/api/v1/instances/${INSTANCE}/work-settings`)
    expect(calls[0].init.method).toBe('GET')
    expect(cache?.detection.effective).toBe(true)
    feed.onEvent(start('t1', { toolName: 'bash', arguments: { command: 'npm run build' } }))
    feed.onEvent(complete('t1'))
    await feed.idle()
    expect(logs.join(' ')).toContain('boom')
  })
})
