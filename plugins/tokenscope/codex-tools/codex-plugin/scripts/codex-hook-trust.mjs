import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { realHome } from '../../plugin/scripts/real-home.mjs'

const MAX_REPLY_BYTES = 512 * 1024
export const EXPECTED_HOOKS = {
  sessionStart: '--baseline',
  stop: '--observe',
  subagentStart: '--baseline-child',
  subagentStop: '--observe-child',
}

// why(provider): Codex runs a hook only while the hash it approved matches; an unapproved or edited hook is skipped silently, so status reports each TokenScope hook's trust.
export function summarizeHooks(hooks, cutover) {
  const ours = hooks.filter(
    (hook) => typeof hook?.command === 'string' && hook.command.includes('codex-thread-sync.mjs'),
  )
  const result = {}
  for (const [event, flag] of Object.entries(EXPECTED_HOOKS)) {
    const matching = ours.filter(
      (hook) =>
        hook.eventName === event &&
        hook.command.includes(` ${flag} `) &&
        hook.command.includes(`--cutover ${cutover}`),
    )
    const runnable = matching.filter((hook) => hook.enabled !== false && hook.trustStatus === 'trusted')
    result[event] = runnable.length
      ? 'trusted'
      : (matching.find((hook) => hook.enabled !== false)?.trustStatus ?? (matching.length ? 'disabled' : 'missing'))
  }
  const otherCutover = ours.filter((hook) => !hook.command.includes(`--cutover ${cutover}`)).length
  return { events: result, ...(otherCutover ? { otherCutover } : {}) }
}

export async function readCodexHooks(codex, { home = realHome(), cutover, spawnAppServer = spawn, timeout = 8_000 } = {}) {
  if (!isAbsolute(codex ?? '')) return { reason: 'codex-path-invalid' }
  const child = spawnAppServer(codex, ['app-server', '--listen', 'stdio://'], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    signal: AbortSignal.timeout(timeout),
  })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  const write = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  try {
    write({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'tokenscope-hook-status', version: '1.0.0' }, capabilities: { experimentalApi: true } },
    })
    let buffer = Buffer.alloc(0)
    for await (const chunk of child.stdout) {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_REPLY_BYTES) return { reason: 'hooks-unavailable' }
      let end
      while ((end = buffer.indexOf(10)) !== -1) {
        const message = JSON.parse(buffer.subarray(0, end).toString('utf8'))
        buffer = buffer.subarray(end + 1)
        if (message?.id === 1) {
          if (message.error) return { reason: 'hooks-unavailable' }
          write({ method: 'initialized' })
          write({ id: 2, method: 'hooks/list', params: { cwds: [home] } })
        } else if (message?.id === 2) {
          const hooks = message.result?.data?.[0]?.hooks
          return Array.isArray(hooks) ? summarizeHooks(hooks, cutover) : { reason: 'hooks-unavailable' }
        }
      }
    }
    return { reason: 'hooks-unavailable' }
  } catch {
    return { reason: 'hooks-unavailable' }
  } finally {
    child.stdin.destroy()
    child.kill()
  }
}
