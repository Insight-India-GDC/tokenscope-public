#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readCodexEnrollment } from './codex-device-store.mjs'
import { sendCodexUsage } from './codex-emit.mjs'
import {
  advanceThreadSnapshot,
  baselineThreadSnapshot,
  isEmptyThread,
  openingFromCreation,
} from './codex-thread-delta.mjs'
import { CODEX_UUID, readCodexThread, threadHash } from './codex-thread-source.mjs'
import {
  pageThreadStates,
  readThreadScanCursor,
  readThreadState,
  saveThreadScanCursor,
  saveThreadState,
  threadControlHome,
  threadStateHome,
  withThreadStateLock,
} from './codex-thread-store.mjs'
import {
  readActiveCutover,
  readCutoverActivatedAt,
  saveWhileActive,
  setCutover,
} from './codex-thread-cutover.mjs'
import { readCodexHooks } from './codex-hook-trust.mjs'
import { isMainModule } from '../../plugin/scripts/is-main.mjs'
import { realHome } from '../../plugin/scripts/real-home.mjs'
import { computeCodeHash, resolveRepoProjectCode } from '../../plugin/scripts/tokenscope-project.mjs'

const HOOK_INPUT_CAP = 256 * 1024
const MAX_PENDING = 256
const MAX_BATCH = 8
const runBudget = 24_000

const HOOK_MODES = ['baseline', 'observe', 'baseline-child', 'observe-child']
const OPENING_HINTS = new Set(['startup', 'clear', 'fork', 'subagent-start'])
const MODES = [
  ...HOOK_MODES,
  'recover',
  'retry',
  'status',
  'activate',
  'deactivate',
  'watch',
]
const WATCH_DELAYS = [3_000, 9_000, 21_000]

function readProjectHash(cwd) {
  if (!cwd) return null
  try {
    return computeCodeHash(resolveRepoProjectCode({ cwd }).code)
  } catch {
    // absent-ok: opening directories without a valid project stay untagged.
    return null
  }
}

function recordGap(state, reason) {
  state.gaps = Math.min(state.gaps + 1, Number.MAX_SAFE_INTEGER)
  state.lastGap = reason
}

function subsequentBaselineChanged(previous, next) {
  const hash = ({ accountKey, models, nativeUsd, estimatedUsd, credits }) =>
    threadHash([accountKey, models, nativeUsd, estimatedUsd, credits])
  return hash(previous) !== hash(next)
}

function delivery(directory, state, { store, send, deadline }) {
  return send(state.pending.slice(0, MAX_BATCH), {
    store,
    deadline,
    async onAcknowledged(record) {
      if (state.pending[0]?.requestId !== record.requestId)
        throw new Error('acknowledgement-out-of-order')
      const pending = state.pending.slice(1)
      await saveThreadState(directory, { ...state, pending })
      state.pending = pending
    },
  })
}

async function upload(directory, state, options) {
  if (!state.pending.length || Date.now() >= options.deadline) return 0
  const before = state.pending.length
  try {
    await withThreadStateLock(directory, () => delivery(directory, state, options), 'upload')
  } catch {
    // why(invariant): the persisted tail can be retried when the sender or an acknowledgement fails.
  }
  return before - state.pending.length
}

async function summarize(directory, options) {
  return withThreadStateLock(directory, async () => {
    const mode = options.mode
    const after = await readThreadScanCursor(directory, mode)
    const page = await pageThreadStates(directory, { after })
    const result = {
      registered: page.total, scanned: 0, pending: 0, gaps: 0, sent: 0, unreadable: 0, scanIncomplete: false,
    }
    let cursor = after
    let visited = 0
    for (const threadId of page.ids) {
      if (Date.now() >= options.deadline) break
      cursor = threadId
      ++visited
      try {
        const visit = async () => {
          const state = await readThreadState(directory, threadId)
          if (!state) return
          ++result.scanned
          result.gaps += state.gaps
          if (mode === 'retry') result.sent += await upload(directory, state, options)
          result.pending += state.pending.length
        }
        if (mode === 'retry') await withThreadStateLock(directory, visit, threadId)
        else await visit()
      } catch {
        result.unreadable++
      }
    }
    const nextCursor = page.hasMore || visited < page.ids.length ? cursor : null
    result.scanIncomplete = result.scanned < page.total
    if (nextCursor !== after) await saveThreadScanCursor(directory, mode, nextCursor)
    return result
  }, options.mode)
}

export async function syncCodexThread({
  mode,
  cutover,
  codex,
  threadId,
  parentThreadId,
  sourceHint,
  home = realHome(),
  store = readCodexEnrollment(home),
  read = readCodexThread,
  send = sendCodexUsage,
  now = () => new Date(),
  deadline = Date.now() + runBudget,
  activatedAt,
  hooks = readCodexHooks,
}) {
  const directory = threadStateHome(home, store.instance_id, cutover)
  const control = threadControlHome(home, store.instance_id)
  const options = { mode, store, send, deadline }
  if (mode === 'activate' || mode === 'deactivate') return setCutover(control, cutover, mode === 'activate')
  if (mode === 'status') {
    const summary = await summarize(directory, options)
    const active = (await readActiveCutover(control)) === cutover
    return { ...summary, active, ...(codex ? { hooks: await hooks(codex, { home, cutover }) } : {}) }
  }
  if (mode === 'retry') return summarize(directory, options)
  if (await readActiveCutover(control) !== cutover) return { reason: 'cutover-inactive' }
  if (mode === 'watch') {
    return withThreadStateLock(directory, async () => {
      for (const delay of WATCH_DELAYS) {
        await sleep(delay)
        const result = await syncCodexThread({ mode: 'recover', cutover, codex, threadId, home, store, read, send, now })
        if (result.reason === 'cutover-inactive' || result.reason === 'unregistered') return result
      }
      return { watched: true }
    }, `watch-${threadId}`)
  }
  const isBaseline = mode === 'baseline' || mode === 'baseline-child'
  const isChild = mode === 'baseline-child' || mode === 'observe-child'
  return withThreadStateLock(
    directory,
    async () => {
      const existing = await readThreadState(directory, threadId)
      if (!existing && !isBaseline) return { reason: 'unregistered' }
      if (mode === 'recover') parentThreadId = existing.parentThreadId
      if (
        (isChild && !parentThreadId) ||
        (existing && (existing.parentThreadId ?? null) !== (parentThreadId ?? null))
      ) {
        return { reason: 'lineage-unverified' }
      }
      const parent = parentThreadId ? await readThreadState(directory, parentThreadId) : null
      const activation = activatedAt ?? (await readCutoverActivatedAt(control))
      const state = existing ?? {
        version: 1,
        threadId,
        ...(parentThreadId ? { parentThreadId } : {}),
        pending: [],
        snapshot: null,
        projectCodeHash: null,
        gaps: 0,
      }
      let source
      if (parentThreadId && (!parent?.snapshot || parent.needsBaseline || parent.parentThreadId)) {
        source = { reason: 'lineage-unverified' }
      } else {
        source = await read(codex, threadId, { home, parentThreadId })
        if (
          parent &&
          source.snapshot &&
          parent.snapshot.accountKey !== source.snapshot.accountKey
        ) {
          source = { reason: 'account-unverified' }
        }
      }
      const observedAt = now().toISOString()
      let reason = source.reason
      let added = 0
      let pricePending = false
      const hint = sourceHint ?? state.openingHint
      if (!source.snapshot) {
        recordGap(state, reason ?? 'source-unavailable')
        if (isBaseline || reason === 'account-unverified' || reason === 'lineage-unverified') {
          state.needsBaseline = true
        }
        if (isBaseline && !state.snapshot && OPENING_HINTS.has(sourceHint)) state.openingHint = sourceHint
      } else if (
        isBaseline || state.needsBaseline ||
        !state.snapshot ||
        state.snapshot.accountKey !== source.snapshot.accountKey
      ) {
        const bornAfterCutover =
          activation !== null && source.createdAt !== null && source.createdAt * 1000 >= activation
        const snapshot = baselineThreadSnapshot(source, observedAt, hint, state.snapshot, bornAfterCutover)
        if (!state.projectEstablished) {
          state.projectCodeHash = parent ? parent.projectCodeHash : readProjectHash(source.cwd)
          state.projectEstablished = true
        }
        const opening = !state.snapshot && !isEmptyThread(source.snapshot)
          ? openingFromCreation(source, observedAt, hint, bornAfterCutover)
          : null
        const late = opening && advanceThreadSnapshot({
          threadId,
          attributionThreadId: parentThreadId ?? threadId,
          projectCodeHash: state.projectCodeHash,
          cutover,
          previous: opening,
          snapshot: source.snapshot,
          observedAt,
        })
        if (late?.next && state.pending.length + late.records.length <= MAX_PENDING) {
          state.snapshot = late.next
          state.pending.push(...late.records)
          added = late.records.length
          pricePending = late.pricePending === true
          if (late.gap) {
            reason = 'measurement-gap'
            recordGap(state, reason)
          }
        } else {
          if (
            (!state.snapshot && !snapshot.zeroOpening) ||
            (state.snapshot && subsequentBaselineChanged(state.snapshot, source.snapshot))
          ) {
            reason = 'baseline-gap'
            recordGap(state, reason)
          }
          state.snapshot = snapshot
        }
        delete state.needsBaseline
        delete state.openingHint
      } else {
        const delta = advanceThreadSnapshot({
          threadId,
          attributionThreadId: parentThreadId ?? threadId,
          projectCodeHash: state.projectCodeHash,
          cutover,
          previous: state.snapshot,
          snapshot: source.snapshot,
          observedAt,
        })
        reason = delta.reason
        if (delta.next && state.pending.length + delta.records.length <= MAX_PENDING) {
          state.snapshot = delta.next
          state.pending.push(...delta.records)
          added = delta.records.length
          pricePending = delta.pricePending === true
          if (delta.gap) reason = 'measurement-gap'
        } else if (delta.next) {
          reason = 'spool-full'
        }
        if (reason) recordGap(state, reason)
      }
      const saved = await saveWhileActive(control, cutover, () => saveThreadState(directory, state))
      if (!saved.saved) return saved
      const sent = isBaseline ? 0 : await upload(directory, state, options)
      return {
        added,
        sent,
        pending: state.pending.length,
        gaps: state.gaps,
        ...(reason ? { reason } : {}),
        ...(!isBaseline && pricePending ? { pricePending: true } : {}),
      }
    },
    threadId,
  )
}

async function readHook(input, mode) {
  let size = 0
  const chunks = []
  for await (const chunk of input) {
    size += chunk.length
    if (size > HOOK_INPUT_CAP) throw new Error('invalid-hook')
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const parentThreadId = typeof body?.session_id === 'string' ? body.session_id.toLowerCase() : null
  if (mode === 'baseline-child' || mode === 'observe-child') {
    const threadId = typeof body?.agent_id === 'string' ? body.agent_id.toLowerCase() : null
    if (!CODEX_UUID.test(parentThreadId ?? '') || threadId === parentThreadId)
      throw new Error('invalid-hook')
    return {
      threadId,
      parentThreadId,
      sourceHint: mode === 'baseline-child' ? 'subagent-start' : null,
    }
  }
  return {
    threadId: typeof body?.session_id === 'string' ? body.session_id.toLowerCase() : null,
    sourceHint: typeof body?.source === 'string' ? body.source : null,
  }
}

export async function runCodexThreadSync(args, input = process.stdin, handle = syncCodexThread) {
  const { values } = parseArgs({
    args,
    options: {
      baseline: { type: 'boolean' },
      observe: { type: 'boolean' },
      'baseline-child': { type: 'boolean' },
      'observe-child': { type: 'boolean' },
      recover: { type: 'string' },
      retry: { type: 'boolean' },
      status: { type: 'boolean' },
      activate: { type: 'boolean' },
      deactivate: { type: 'boolean' },
      watch: { type: 'string' },
      cutover: { type: 'string' },
      codex: { type: 'string' },
    },
  })
  const selected = MODES.filter((mode) => Object.hasOwn(values, mode))
  if (selected.length !== 1 || !CODEX_UUID.test(values.cutover ?? ''))
    throw new Error('arguments-invalid')
  const [mode] = selected
  const hook = HOOK_MODES.includes(mode)
  const detail = hook ? await readHook(input, mode) : { threadId: (values.recover ?? values.watch)?.toLowerCase() }
  if (
    (hook || mode === 'recover' || mode === 'watch') &&
    (!CODEX_UUID.test(detail.threadId ?? '') || !isAbsolute(values.codex ?? ''))
  )
    throw new Error('arguments-invalid')
  const options = {
    mode,
    cutover: values.cutover.toLowerCase(),
    codex: values.codex,
    ...detail,
  }
  const result = await handle(options)
  const needsWatch = result?.pending > 0 || result?.added === 0 || result?.pricePending === true || result?.reason === 'busy'
  const watch = ['observe', 'observe-child'].includes(mode) && needsWatch
    ? [detail.threadId, options.cutover, options.codex]
    : null
  return { hook, result, watch }
}

if (isMainModule(import.meta.url)) {
  const hook = HOOK_MODES.some((mode) => process.argv.includes(`--${mode}`))
  try {
    const { result, watch } = await runCodexThreadSync(process.argv.slice(2))
    if (watch) {
      const [threadId, cutover, codex] = watch
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--watch', threadId, '--cutover', cutover, '--codex', codex], {
        cwd: realHome(), detached: true, stdio: 'ignore', windowsHide: true,
      })
      child.on('error', () => {})
      child.unref()
    }
    if (hook && !process.argv.includes('--baseline') && !process.argv.includes('--baseline-child')) {
      process.stdout.write('{}\n')
    }
    if (!hook) {
      process.stdout.write(JSON.stringify(result) + '\n')
      if (result.reason && (process.argv.includes('--activate') || process.argv.includes('--deactivate'))) process.exitCode = 1
    }
  } catch {
    if (!hook) {
      process.stdout.write(JSON.stringify({ reason: 'thread-sync-unavailable' }) + '\n')
      process.exitCode = 1
    }
  }
}
