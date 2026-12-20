// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { codexCutoverConfig } from '../../../codex-plugin/scripts/codex-cutover-config.mjs'

const cutover = '9a1e0000-0000-4000-8000-000000000001'
const config = {
  node: '/token scope/node',
  helper: "/token scope/O'Neil/codex-thread-sync.mjs",
  codex: '/token scope/bin/codex',
  cutover,
  os: 'linux',
}

describe('Codex cutover config', () => {
  it.skipIf(process.platform === 'win32')('keeps the exporter and all attribution hooks in one fragment with the same activation ID', () => {
    const fragment = codexCutoverConfig(config)
    expect(fragment).toContain('[otel]\nexporter = "none"')
    expect(fragment).toContain('matcher = "startup|resume|clear|fork"')
    expect(fragment).toContain(`--activate --cutover ${cutover}`)
    expect(fragment).toContain(`--status --cutover ${cutover} --codex`)
    expect(fragment.match(/--cutover /g)).toHaveLength(6)
    expect(fragment).not.toContain('UserPromptSubmit')

    const commands = fragment.match(/^command = (.+)$/gm)?.map((line) => JSON.parse(line.slice(10)))
    expect(commands).toHaveLength(4)
    const modes = ['--baseline', '--observe', '--baseline-child', '--observe-child']
    for (const [index, command] of commands!.entries()) {
      const args = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\n' "$@"`], {
        encoding: 'utf8',
      }).trimEnd().split('\n')
      expect(args).toEqual([
        config.node, config.helper, modes[index],
        '--cutover', cutover, '--codex', config.codex,
      ])
    }
  })

  it('rejects unsafe command input and keeps unverified Windows setup disabled', () => {
    expect(() => codexCutoverConfig({ ...config, helper: '/bad\npath' })).toThrow('control characters')
    expect(() => codexCutoverConfig({ ...config, cutover: 'bad-id' })).toThrow('UUID')
    expect(() => codexCutoverConfig({ ...config, codex: 'codex' })).toThrow('absolute paths')
    expect(() => codexCutoverConfig({ ...config, os: 'win32' })).toThrow('Windows')
  })
})
