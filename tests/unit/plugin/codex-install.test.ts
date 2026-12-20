// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { operatorCodexOrigin } from '../../../codex-plugin/scripts/codex-device-store.mjs'
import { installCodexTools } from '../../../codex-plugin/scripts/codex-install.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const source = join(root, 'plugins/tokenscope/codex-tools')

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokenscope-codex-install-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

// why(invariant): Codex setup is Linux and macOS only (docs/wiki/Codex-Client.md); these checks assert POSIX modes and symlinks.
describe.skipIf(process.platform === 'win32')('installCodexTools', () => {
  it('copies the helpers and records the origin privately', () => {
    const result = installCodexTools({ origin: 'https://ts.example.com', home, source })
    expect(result).toMatchObject({ origin: 'https://ts.example.com', previous_origin: null, helpers_installed: true })
    expect(existsSync(join(result.helper_dir, 'codex-redeem.mjs'))).toBe(true)
    expect(existsSync(join(home, '.tokenscope/codex-tools/plugin/scripts/argv-guard.mjs'))).toBe(true)
    expect(statSync(join(home, '.tokenscope/codex-server-url')).mode & 0o077).toBe(0)
    expect(operatorCodexOrigin(home)).toBe('https://ts.example.com')
  })

  it('is idempotent, replaces a stale helper copy and reports a changed origin', () => {
    installCodexTools({ origin: 'https://one.example.com', home, source })
    writeFileSync(join(home, '.tokenscope/codex-tools/stale.txt'), 'old')
    const again = installCodexTools({ origin: 'https://two.example.com', home, source })
    expect(again.previous_origin).toBe('https://one.example.com')
    expect(existsSync(join(home, '.tokenscope/codex-tools/stale.txt'))).toBe(false)
    expect(readFileSync(join(home, '.tokenscope/codex-server-url'), 'utf8')).toBe('https://two.example.com\n')
    const third = installCodexTools({ origin: 'https://two.example.com', home, source })
    expect(third.previous_origin).toBe('https://two.example.com')
  })

  it('does not copy over itself when run from the installed copy', () => {
    installCodexTools({ origin: 'https://ts.example.com', home, source })
    const installed = join(home, '.tokenscope/codex-tools')
    expect(installCodexTools({ origin: 'https://ts.example.com', home, source: installed }).helpers_installed).toBe(false)
    expect(existsSync(join(installed, 'codex-plugin/scripts/codex-redeem.mjs'))).toBe(true)
  })

  it('allows http only on loopback', () => {
    expect(installCodexTools({ origin: 'http://localhost:3000', home, source }).origin).toBe('http://localhost:3000')
  })

  it.each(['http://ts.example.com', 'https://ts.example.com/api/v1/mcp', 'https://u:p@ts.example.com', 'ts.example.com', '', '--origin'])(
    'refuses %j and writes nothing',
    (origin) => {
      expect(() => installCodexTools({ origin, home, source })).toThrow()
      expect(existsSync(join(home, '.tokenscope'))).toBe(false)
    },
  )

  it('refuses a symlinked helper directory', () => {
    mkdirSync(join(home, '.tokenscope'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'tokenscope-codex-elsewhere-'))
    try {
      execFileSync('ln', ['-s', elsewhere, join(home, '.tokenscope/codex-tools')])
      expect(() => installCodexTools({ origin: 'https://ts.example.com', home, source })).toThrow(/symbolic link/)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})
