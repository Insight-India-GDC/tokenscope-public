import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { realHome } from '../../plugin/scripts/real-home.mjs'

const MAX_REPLY_BYTES = 512 * 1024
const MAX_MODEL_GROUPS = 128
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_USER_ID = /^[A-Za-z0-9_-]{1,160}$/
const PERSONAL_PLANS = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax'])
export const CODEX_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function threadHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

const safeNumber = (n) => Number.isSafeInteger(n) && n >= 0
const uuid = (value) => typeof value === 'string' && CODEX_UUID.test(value)
const text = (value, match) => typeof value === 'string' && match.test(value)

function accountEvidence(result) {
  const workspace = result?.workspaceRouting?.chatgptAccountId
  const user = result?.userId
  if (result?.account?.type !== 'chatgpt' || !text(user, SAFE_USER_ID)) return null
  const personal = PERSONAL_PLANS.has(result.account.planType)
  if (!uuid(workspace) && (!personal || workspace != null)) return null
  return threadHash(['codex-thread-account-v2', workspace?.toLowerCase() ?? null, user, personal])
}

function combineCount(a, b) {
  return a === null || b === null || !safeNumber(a + b) ? null : a + b
}

function counts(group) {
  const { netNewInputTokens, inputTokens, cachedInputTokens, outputTokens } = group
  const cache = safeNumber(cachedInputTokens) ? cachedInputTokens : null
  const subtractable = safeNumber(inputTokens) && cache !== null && inputTokens >= cache
  const input = safeNumber(netNewInputTokens)
    ? netNewInputTokens
    : subtractable
      ? inputTokens - cache
      : null
  if (subtractable && input !== inputTokens - cache) return [null, null, null]
  return [input, safeNumber(outputTokens) ? outputTokens : null, cache]
}

export function normalizeThreadSource({
  threadId,
  parentThreadId,
  account,
  finalAccount,
  thread,
  usage,
}) {
  const identity = accountEvidence(account)
  const finalIdentity = accountEvidence(finalAccount)
  if (!identity || !finalIdentity || identity !== finalIdentity)
    return { reason: 'account-unverified' }
  if (thread?.id !== threadId) return { reason: 'thread-unavailable' }
  const declaredParent = thread.source?.subAgent?.thread_spawn?.parent_thread_id
  if (parentThreadId) {
    if (
      (thread.parentThreadId ?? declaredParent) !== parentThreadId ||
      (declaredParent && declaredParent !== parentThreadId) ||
      thread.attachedToThreadId
    ) {
      return { reason: 'lineage-unverified' }
    }
  } else {
    if (thread.parentThreadId || thread.attachedToThreadId || thread.source?.subAgent)
      return { reason: 'lineage-unverified' }
    if (!['cli', 'exec', 'vscode'].includes(thread.source)) return { reason: 'source-unverified' }
  }
  if (
    usage?.threadId !== threadId ||
    !Array.isArray(usage.groups) ||
    usage.groups.length > MAX_MODEL_GROUPS
  )
    return { reason: 'usage-unavailable' }

  const grouped = new Map()
  for (const group of usage.groups) {
    if (!group || typeof group !== 'object') return { reason: 'usage-unavailable' }
    const model = text(group.model, MODEL) ? group.model : 'unknown'
    const values = counts(group)
    const prior = grouped.get(model)
    grouped.set(model, prior ? values.map((n, i) => combineCount(n, prior[i])) : values)
  }
  return {
    snapshot: {
      accountKey: identity,
      models: [...grouped].sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
      nativeUsd: safeNumber(usage.nativeUsageUsdMicros) ? usage.nativeUsageUsdMicros : null,
      estimatedUsd: safeNumber(usage.estimatedUsageUsdMicros)
        ? usage.estimatedUsageUsdMicros
        : null,
      credits: safeNumber(usage.estimatedUsageCreditsMicros)
        ? usage.estimatedUsageCreditsMicros
        : null,
    },
    cwd: typeof thread.cwd === 'string' && isAbsolute(thread.cwd) ? thread.cwd : null,
    createdAt: Number.isSafeInteger(thread.createdAt) ? thread.createdAt : null,
    noFork: thread.forkedFromId === null,
    verifiedFork: uuid(thread.forkedFromId),
    verifiedChild: Boolean(parentThreadId),
  }
}

function send(child, payload) {
  child.stdin.write(JSON.stringify(payload) + '\n')
}

export async function readCodexThread(
  codex,
  threadId,
  { spawnAppServer = spawn, home = realHome(), timeout = 8_000, parentThreadId } = {},
) {
  if (!isAbsolute(codex) || !uuid(threadId)) return { reason: 'source-unavailable' }
  const child = spawnAppServer(
    codex,
    [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'otel.exporter="none"',
      '-c',
      'otel.trace_exporter="none"',
      '-c',
      'otel.metrics_exporter="none"',
    ],
    {
      cwd: home,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      signal: AbortSignal.timeout(timeout),
    },
  )
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  const params = { threadId }
  const requests = [
    [
      'initialize',
      {
        clientInfo: { name: 'tokenscope-thread-sync', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      },
    ],
    ['account/read', { refreshToken: false }],
    ['thread/read', { ...params, includeTurns: false }],
    ['account/usage/read', params],
    ['account/read', { refreshToken: false }],
  ]
  let id = 1
  const results = []
  const request = () => {
    const [method, params] = requests[id - 1]
    send(child, { id, method, params })
  }
  try {
    request()
    let remaining = Buffer.alloc(0)
    for await (const chunk of child.stdout) {
      remaining = Buffer.concat([remaining, chunk])
      if (remaining.length > MAX_REPLY_BYTES) return { reason: 'source-unavailable' }
      let end
      while ((end = remaining.indexOf(10)) !== -1) {
        const message = JSON.parse(remaining.subarray(0, end).toString('utf8'))
        remaining = remaining.subarray(end + 1)
        if (message?.id !== id) continue
        if (message.error || !message.result)
          return { reason: id === 3 ? 'thread-unavailable' : 'source-unavailable' }
        results.push(message.result)
        if (id === 1) send(child, { method: 'initialized' })
        if (id === requests.length) {
          const [, account, metadata, measures, finalAccount] = results
          return normalizeThreadSource({
            threadId,
            parentThreadId,
            account,
            finalAccount,
            thread: metadata.thread,
            usage: measures.threadUsage,
          })
        }
        ++id
        request()
      }
    }
    return { reason: 'source-unavailable' }
  } catch {
    return { reason: 'source-unavailable' }
  } finally {
    child.stdin.destroy()
    child.kill()
  }
}
