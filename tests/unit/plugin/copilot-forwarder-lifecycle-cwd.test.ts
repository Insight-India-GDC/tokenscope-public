import { describe, it, expect, afterEach } from 'vitest'
const { resolveProjectDir, refreshPlacementSettings } = await import('../../../copilot-plugin/hooks/forwarder-lifecycle.mjs')

describe('resolveProjectDir — project root comes from env, not the plugin-dir cwd', () => {
  const saved = {
    copilot: process.env.COPILOT_PROJECT_DIR,
    claude: process.env.CLAUDE_PROJECT_DIR,
  }
  afterEach(() => {
    if (saved.copilot === undefined) delete process.env.COPILOT_PROJECT_DIR
    else process.env.COPILOT_PROJECT_DIR = saved.copilot
    if (saved.claude === undefined) delete process.env.CLAUDE_PROJECT_DIR
    else process.env.CLAUDE_PROJECT_DIR = saved.claude
  })

  it('prefers COPILOT_PROJECT_DIR (the project root Copilot hands the hook)', () => {
    process.env.COPILOT_PROJECT_DIR = '/proj/a'
    process.env.CLAUDE_PROJECT_DIR = '/proj/claude'
    expect(resolveProjectDir()).toBe('/proj/a')
  })

  it('falls back to CLAUDE_PROJECT_DIR when COPILOT_PROJECT_DIR is unset', () => {
    delete process.env.COPILOT_PROJECT_DIR
    process.env.CLAUDE_PROJECT_DIR = '/proj/b'
    expect(resolveProjectDir()).toBe('/proj/b')
  })

  it('falls back to process.cwd() when neither env is set (the forwarder guard then warns)', () => {
    delete process.env.COPILOT_PROJECT_DIR
    delete process.env.CLAUDE_PROJECT_DIR
    expect(resolveProjectDir()).toBe(process.cwd())
  })
})

describe('refreshPlacementSettings: the legacy lane keeps the placement switch fresh', () => {
  const okCred = () => ({ ok: true })
  it('refreshes the Copilot settings cache once at session start', async () => {
    const calls: { tool: string; dir: string }[] = []
    const refresh = async (o: { tool: string; dir: string }) => {
      calls.push({ tool: o.tool, dir: o.dir })
      return { ok: true }
    }
    expect(await refreshPlacementSettings({ dir: '/state', refresh, credential: okCred })).toBe(true)
    expect(calls).toEqual([{ tool: 'copilot-cli', dir: '/state' }])
  })
  it('does nothing without a credential', async () => {
    let called = false
    const refresh = async () => { called = true; return { ok: true } }
    expect(await refreshPlacementSettings({ dir: '/state', refresh, credential: () => ({ ok: false }) })).toBe(false)
    expect(called).toBe(false)
  })
  it('never holds the start: a hung or failing read is capped and placement stays off', async () => {
    const hung = () => new Promise(() => {})
    expect(await refreshPlacementSettings({ dir: '/state', refresh: hung, credential: okCred, capMs: 20 })).toBe(false)
    const boom = async () => { throw new Error('offline') }
    expect(await refreshPlacementSettings({ dir: '/state', refresh: boom, credential: okCred })).toBe(false)
  })
})
