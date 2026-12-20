// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSourceFlags, workSourcesReport, workSourcesStatus } from '../../../plugin/scripts/work-status.mjs'
import { detectionEffective, readSettingsCache } from '../../../plugin/scripts/work-client.mjs'
import { loadState } from '../../../plugin/scripts/work-feed.mjs'
import { emptyState } from '../../../plugin/scripts/work-detect.mjs'
import { BEARER, INSTANCE, OFF, ON, makeDir, writeCredential, writeSettings } from './helpers/work-harness'

const ENV = { TOKENSCOPE_BEARER_ENDPOINT: BEARER }
const reply = (detection: typeof ON, assistant: typeof ON = OFF) => ({ assistant, detection })

function recorder(response: Record<string, unknown> | Error) {
  const calls: Array<{ url: string; method: string; body: unknown }> = []
  const fetchImpl = (async (url: string, init: { method: string; body?: string }) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined })
    if (response instanceof Error) throw response
    return new Response(JSON.stringify(response), { status: 200 })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('status flags', () => {
  it('reads --detection and --assistant, on or off', () => {
    expect(parseSourceFlags(['--session', 'x'])).toBeNull()
    expect(parseSourceFlags(['--detection', 'off'])).toEqual({ detection_off: true })
    expect(parseSourceFlags(['--detection', 'on', '--assistant', 'off'])).toEqual({ detection_off: false, assistant_off: true })
    expect(() => parseSourceFlags(['--detection', 'maybe'])).toThrow(/on or off/)
    expect(() => parseSourceFlags(['--detection'])).toThrow()
  })
})

describe('workSourcesStatus', () => {
  it('shows org, opt-out and effective for both sources, and refreshes the local cache', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const { fetchImpl, calls } = recorder(reply({ org_on: true, opted_out: true, effective: false }, ON))
    const r = await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: [], fetchImpl })
    expect(calls).toEqual([{ url: `https://ts.example.com/api/v1/instances/${INSTANCE}/work-settings`, method: 'GET', body: undefined }])
    expect(r.known).toBe(true)
    expect(r.detection).toMatchObject({ org_on: true, opted_out: true, effective: false })
    expect(r.detection.message).toContain('you have turned it off')
    expect(r.assistant.message).toBe('Assistant: on.')
    expect(detectionEffective(dir, 'claude-code')).toBe(false)
  })

  it('--detection off puts the preference and turns the local cache off at once', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    expect(detectionEffective(dir, 'claude-code')).toBe(true)
    const { fetchImpl, calls } = recorder(reply({ org_on: true, opted_out: true, effective: false }))
    const r = await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: ['--detection', 'off'], fetchImpl })
    expect(calls[0]).toMatchObject({ method: 'PUT', body: { detection_off: true } })
    expect(r.changed).toBe(true)
    expect(detectionEffective(dir, 'claude-code')).toBe(false)
  })

  it('--detection on turns it back on when the organisation allows it', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', { org_on: true, opted_out: true, effective: false })
    const { fetchImpl, calls } = recorder(reply(ON))
    await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: ['--detection', 'on'], fetchImpl })
    expect(calls[0].body).toEqual({ detection_off: false })
    expect(detectionEffective(dir, 'claude-code')).toBe(true)
  })

  it('--detection on releases the off stops of sessions already running, and keeps an overruled one', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', { org_on: true, opted_out: true, effective: false })
    const stopped = (stop: string) => JSON.stringify({ engine: { ...emptyState(), stop } })
    mkdirSync(join(dir, 'work-detect'), { recursive: true })
    writeFileSync(join(dir, 'work-detect', 'session-off-01.json'), stopped('off'))
    writeFileSync(join(dir, 'work-detect', 'session-over-01.json'), stopped('overruled'))
    const { fetchImpl } = recorder(reply(ON))
    await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: ['--detection', 'on'], fetchImpl })
    expect(loadState(dir, 'session-off-01').engine.stop).toBeNull()
    expect(loadState(dir, 'session-over-01').engine.stop).toBe('overruled')
  })

  it('says so, and keeps the cache, when the choice could not be saved', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const { fetchImpl } = recorder(new Error('down'))
    const r = await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: ['--detection', 'off'], fetchImpl })
    expect(r.changed).toBe(false)
    expect(r.error).toMatch(/Could not save your choice/)
    expect(detectionEffective(dir, 'claude-code')).toBe(true)
  })

  it('falls back to the cache for a plain status when TokenScope is unreachable, and says unknown with none', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const { fetchImpl } = recorder(new Error('down'))
    expect((await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: [], fetchImpl })).known).toBe(false)
    writeSettings(dir, 'claude-code', ON)
    expect((await workSourcesStatus({ tool: 'claude-code', dir, env: ENV, argv: [], fetchImpl })).detection.effective).toBe(true)
  })

  it('works for the Copilot device with its own store', async () => {
    const dir = makeDir()
    writeCredential(dir, 'copilot-cli')
    const { fetchImpl, calls } = recorder(reply(ON))
    await workSourcesStatus({ tool: 'copilot-cli', dir, argv: ['--detection', 'off'], fetchImpl })
    expect(calls[0].url).toContain(`/instances/${INSTANCE}/work-settings`)
    expect(readSettingsCache(dir, 'copilot-cli')?.detection.effective).toBe(true)
  })

  it('reports an org that has it off in plain words', () => {
    expect(workSourcesReport({ assistant: OFF, detection: OFF }).detection.message).toContain('off for your organisation')
  })
})

describe('both clients offer it', () => {
  it('the commands and skills document the flags', () => {
    const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
    for (const p of ['plugin/commands/status.md', 'copilot-plugin/skills/status/SKILL.md']) {
      expect(read(p), p).toContain('--detection off')
      expect(read(p), p).toContain('--assistant off')
      expect(read(p), p).toContain('work_sources')
    }
  })
})
