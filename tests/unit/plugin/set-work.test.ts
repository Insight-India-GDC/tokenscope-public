// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSetWorkArgs, runSetWork } from '../../../plugin/scripts/set-work.mjs'
import { BEARER, INSTANCE, SESSION, bodies, makeDir, okFetch, writeCredential } from './helpers/work-harness'

const ENV = { TOKENSCOPE_BEARER_ENDPOINT: BEARER }

describe('set-work.mjs arguments', () => {
  it('defaults the source to orchestrator and the tool to claude-code', () => {
    expect(parseSetWorkArgs(['--session', SESSION, '--activity', 'Development'])).toEqual({
      session_id: SESSION,
      activity: 'Development',
      source: 'orchestrator',
      tool: 'claude-code',
    })
  })

  it('takes every field', () => {
    const a = parseSetWorkArgs([
      '--session', SESSION, '--activity', 'Rework', '--work-item', 'widgets#1566', '--use-case', 'fixing CI',
      '--from', '2026-12-12T01:00:00Z', '--delivered', '--source', 'person', '--tool', 'copilot-cli',
    ])
    expect(a).toMatchObject({ work_item: 'widgets#1566', use_case: 'fixing CI', from: '2026-12-12T01:00:00Z', delivered: true, source: 'person', tool: 'copilot-cli' })
  })

  it('allows a delivered mark without an activity only for a named work item', () => {
    expect(parseSetWorkArgs(['--session', SESSION, '--work-item', 'x#1', '--delivered']).delivered).toBe(true)
    expect(() => parseSetWorkArgs(['--session', SESSION, '--delivered'])).toThrow(/--activity is required/)
  })

  it.each([
    [['--activity', 'x']],
    [['--session', SESSION, '--activity', 'x', '--source', 'detection']],
    [['--session', SESSION, '--activity', 'x', '--source', 'assistant']],
    [['--session', SESSION, '--activity', 'x', '--tool', 'other']],
    [['--session', SESSION, '--activity']],
    [['--session', SESSION, '--activity', 'x', '--activity', 'y']],
    [['--session', SESSION, '--activity', 'x', '--bogus', 'y']],
  ])('refuses %j', (argv) => {
    expect(() => parseSetWorkArgs(argv)).toThrow()
  })
})

describe('set-work.mjs run', () => {
  const argv = ['--session', SESSION, '--activity', 'Development', '--work-item', 'widgets#1566']

  it('posts to the instance route with the device credential; exit 0 when applied', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const { fetchImpl, calls } = okFetch({ applied: true, placed_rows: 3 })
    const r = await runSetWork(argv, { env: ENV, dir, fetchImpl })
    expect(r).toEqual({ code: 0, out: { applied: true, placed_rows: 3 } })
    expect(calls[0].url).toBe(`https://ts.example.com/api/v1/instances/${INSTANCE}/work`)
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(calls[0].init.redirect).toBe('error')
    expect(bodies(calls)[0]).toEqual({ session_id: SESSION, activity: 'Development', work_item: 'widgets#1566', source: 'orchestrator' })
  })

  it('exit 2 and the reason when not applied', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const { fetchImpl } = okFetch({ applied: false, reason: 'overruled', current_source: 'person' })
    expect(await runSetWork(argv, { env: ENV, dir, fetchImpl })).toEqual({
      code: 2,
      out: { applied: false, reason: 'overruled', current_source: 'person' },
    })
  })

  it('exit 1 for a refusal, with the server detail', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const fetchImpl = (async () => new Response(JSON.stringify({ detail: 'unknown use case "x"' }), { status: 400 })) as unknown as typeof fetch
    expect(await runSetWork(argv, { env: ENV, dir, fetchImpl })).toEqual({ code: 1, out: { ok: false, error: 'http-400', detail: 'unknown use case "x"' } })
  })

  it('exit 1 when the server is down or the device is not set up', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    expect((await runSetWork(argv, { env: ENV, dir, fetchImpl: down })).code).toBe(1)
    expect((await runSetWork(argv, { env: {}, dir })).out).toEqual({ ok: false, error: 'not-configured' })
    expect((await runSetWork(argv, { env: ENV, dir: makeDir() })).out).toEqual({ ok: false, error: 'no-token' })
  })

  it('refuses an unsafe endpoint before sending the credential', async () => {
    const dir = makeDir()
    writeCredential(dir)
    const { fetchImpl, calls } = okFetch()
    const evil = 'http://attacker.example.net/api/v1/instances/' + INSTANCE + '/bearer'
    const r = await runSetWork(argv, { env: { TOKENSCOPE_BEARER_ENDPOINT: evil }, dir, fetchImpl })
    expect(r.code).toBe(1)
    expect(calls).toHaveLength(0)
  })

  it('is documented in the plugin README', () => {
    const readme = readFileSync(join(process.cwd(), 'plugin/README.md'), 'utf8')
    expect(readme).toContain('set-work.mjs')
    expect(readme).toContain('set_work')
  })
})
