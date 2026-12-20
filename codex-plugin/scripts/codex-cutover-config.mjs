#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { platform } from 'node:os'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isMainModule } from '../../plugin/scripts/is-main.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function shellWord(value) {
  const control = (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
  if (typeof value !== 'string' || value.length === 0 || Array.from(value).some(control)) {
    throw new Error('Use an executable path without control characters.')
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function codexCutoverConfig({ node, helper, codex, cutover, os = platform() }) {
  if (os === 'win32') throw new Error('The TokenScope Codex CLI cutover has not been qualified on Windows.')
  if (!UUID.test(cutover)) throw new Error('The Codex cutover ID must be a UUID.')
  if (![node, helper, codex].every((path) => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Provide absolute paths to Node.js, the TokenScope helper, and the installed Codex launcher.')
  }

  const command = `${shellWord(node)} ${shellWord(helper)}`
  const hook = (mode) => JSON.stringify(`${command} ${mode} --cutover ${cutover} --codex ${shellWord(codex)}`)

  return `# Merge into config.toml in one edit. Close every old Codex process, then run:
# ${command} --activate --cutover ${cutover}
# Start Codex after activation succeeds and approve the four TokenScope hooks when it asks.
# Codex skips an unapproved or edited hook, so check them with:
# ${command} --status --cutover ${cutover} --codex ${shellWord(codex)}
[otel]
exporter = "none"

[[hooks.SessionStart]]
matcher = "startup|resume|clear|fork"

[[hooks.SessionStart.hooks]]
type = "command"
command = ${hook('--baseline')}
timeout = 15

[[hooks.Stop]]

[[hooks.Stop.hooks]]
type = "command"
command = ${hook('--observe')}
timeout = 30

[[hooks.SubagentStart]]

[[hooks.SubagentStart.hooks]]
type = "command"
command = ${hook('--baseline-child')}
timeout = 15

[[hooks.SubagentStop]]

[[hooks.SubagentStop.hooks]]
type = "command"
command = ${hook('--observe-child')}
timeout = 30
`
}

if (isMainModule(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { codex: { type: 'string' } } })
    process.stdout.write(codexCutoverConfig({
      node: process.execPath,
      helper: fileURLToPath(new URL('./codex-thread-sync.mjs', import.meta.url)),
      codex: values.codex,
      cutover: randomUUID(),
    }))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
