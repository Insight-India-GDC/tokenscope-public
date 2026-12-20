#!/usr/bin/env node
import { assertAllowedApiBase, flagValue, readHandoffCodeFromStdin } from '../../plugin/scripts/argv-guard.mjs'
import {
  codexEnrollmentStatus,
  operatorCodexOrigin,
  saveCodexEnrollment,
} from './codex-device-store.mjs'
import { isMainModule } from '../../plugin/scripts/is-main.mjs'
import { realHome } from '../../plugin/scripts/real-home.mjs'

export async function codexRedeem(argv, home = realHome()) {
  if (argv.length === 1 && argv[0] === '--status') return codexEnrollmentStatus(home)
  let handoffCode
  let apiBaseArg
  let fromStdin = false
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (flag === '--handoff-code-stdin' && !fromStdin && handoffCode === undefined) {
      fromStdin = true
      index -= 1
    } else if (flag === '--handoff-code' && handoffCode === undefined && !fromStdin) {
      handoffCode = flagValue(argv, index + 1, flag, { allowLeadingDash: true })
    } else if (flag === '--api-base' && apiBaseArg === undefined) {
      apiBaseArg = flagValue(argv, index + 1, flag)
    } else {
      throw new Error('Use --status or --handoff-code <code> with an optional --api-base <origin>.')
    }
  }
  if (fromStdin) handoffCode = await readHandoffCodeFromStdin()
  if (!handoffCode || !/^[A-Za-z0-9_-]{10,512}$/.test(handoffCode))
    throw new Error('Invalid handoff code.')

  const configuredOrigin = operatorCodexOrigin(home)
  const allowed = configuredOrigin ? [configuredOrigin] : []
  if (!apiBaseArg && !configuredOrigin) {
    throw new Error(
      'Set the trusted TokenScope origin in ~/.tokenscope/codex-server-url before redeeming.',
    )
  }
  const apiBase = assertAllowedApiBase(apiBaseArg ?? configuredOrigin, { allowed })
  let response
  try {
    response = await fetch(`${apiBase}/api/v1/setup/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ handoff_code: handoffCode }),
    })
  } catch {
    throw new Error('Could not reach the TokenScope redeem endpoint.')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`TokenScope rejected the handoff (HTTP ${response.status}).`)
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new Error('TokenScope returned an unreadable redeem response.')
  }
  return saveCodexEnrollment(home, data, apiBase)
}

if (isMainModule(import.meta.url)) {
  try {
    process.stdout.write(JSON.stringify(await codexRedeem(process.argv.slice(2))) + '\n')
  } catch (err) {
    process.stderr.write(`[tokenscope] ${err.message}\n`)
    process.exitCode = 1
  }
}
