#!/usr/bin/env node
import { cpSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertAllowedApiBase, flagValue } from '../../plugin/scripts/argv-guard.mjs'
import { isMainModule } from '../../plugin/scripts/is-main.mjs'
import { realHome } from '../../plugin/scripts/real-home.mjs'
import { operatorCodexOrigin } from './codex-device-store.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const bundledTools = resolve(here, '..', '..')

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${path} must be a regular directory.`)
}

export function installCodexTools({ origin, home = realHome(), source = bundledTools }) {
  // why(security): the origin is the only place redeem will send a handoff code; it must be https (or loopback http) and a bare origin.
  const apiBase = assertAllowedApiBase(origin, { allowed: [String(origin ?? '').trim()], flag: '--origin' })
  if (apiBase !== String(origin).trim().replace(/\/$/, '')) throw new Error('Give the origin only, for example https://tokenscope.example.com.')

  const state = join(home, '.tokenscope')
  privateDirectory(state)
  const target = join(state, 'codex-tools')
  let installed = false
  if (resolve(source) !== resolve(target)) {
    try {
      if (lstatSync(target).isSymbolicLink()) throw new Error(`${target} must not be a symbolic link.`)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    const next = `${target}.new-${process.pid}`
    const old = `${target}.old-${process.pid}`
    rmSync(next, { recursive: true, force: true })
    cpSync(source, next, { recursive: true })
    rmSync(old, { recursive: true, force: true })
    try {
      renameSync(target, old)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    renameSync(next, target)
    rmSync(old, { recursive: true, force: true })
    installed = true
  }

  const file = join(state, 'codex-server-url')
  let previous
  try {
    previous = operatorCodexOrigin(home)
  } catch {
    previous = null
  }
  rmSync(file, { force: true })
  writeFileSync(file, `${apiBase}\n`, { mode: 0o600 })
  if (operatorCodexOrigin(home) !== apiBase) throw new Error('Could not record the origin.')

  const scripts = join(target, 'codex-plugin', 'scripts')
  return {
    origin: apiBase,
    previous_origin: previous,
    helpers_installed: installed,
    helper_dir: scripts,
    config_helper: join(scripts, 'codex-cutover-config.mjs'),
    sync_helper: join(scripts, 'codex-thread-sync.mjs'),
    redeem_helper: join(scripts, 'codex-redeem.mjs'),
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const argv = process.argv.slice(2)
    if (argv.length !== 2 || argv[0] !== '--origin') throw new Error('Use --origin <https-origin>.')
    process.stdout.write(JSON.stringify(installCodexTools({ origin: flagValue(argv, 1, '--origin') })) + '\n')
  } catch (err) {
    process.stderr.write(`[tokenscope] ${err.message}\n`)
    process.exitCode = 1
  }
}
