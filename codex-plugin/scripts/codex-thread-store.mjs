import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { assertConfinedPath } from '../../plugin/scripts/argv-guard.mjs'
import { CODEX_UUID } from './codex-thread-source.mjs'

const MAX_STATE_BYTES = 512 * 1024
const MAX_SCAN = 1024
const LOCK_STALE_MS = 180_000

export function threadStateHome(home, enrolledInstance, cutover) {
  if (!CODEX_UUID.test(enrolledInstance ?? '') || !CODEX_UUID.test(cutover ?? ''))
    throw new Error('state-scope-invalid')
  return assertConfinedPath(
    join(
      home,
      '.tokenscope',
      'codex-thread-sync',
      enrolledInstance.toLowerCase(),
      cutover.toLowerCase(),
    ),
    { flag: 'Codex thread state', roots: [home], refuseInsideRepo: true },
  )
}

export function threadControlHome(home, enrolledInstance) {
  if (!CODEX_UUID.test(enrolledInstance ?? '')) throw new Error('state-scope-invalid')
  return assertConfinedPath(
    join(home, '.tokenscope', 'codex-thread-sync', enrolledInstance.toLowerCase()),
    { flag: 'Codex thread control', roots: [home], refuseInsideRepo: true },
  )
}

function statePath(directory, threadId) {
  if (!CODEX_UUID.test(threadId ?? '')) throw new Error('thread-id-invalid')
  return join(directory, `${threadId.toLowerCase()}.json`)
}

export async function readThreadState(directory, threadId) {
  let file
  try {
    file = await open(
      statePath(directory, threadId),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const info = await file.stat()
    if (
      !info.isFile() ||
      info.size > MAX_STATE_BYTES ||
      (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))
    ) {
      throw new Error('state-invalid')
    }
    const state = JSON.parse(await file.readFile('utf8'))
    if (
      state.version !== 1 ||
      state.threadId !== threadId ||
      !Array.isArray(state.pending) ||
      !Number.isSafeInteger(state.gaps) ||
      state.gaps < 0
    ) {
      throw new Error('state-invalid')
    }
    return state
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('state-invalid', { cause: error })
  } finally {
    await file?.close()
  }
}

async function saveThreadJson(path, value) {
  const body = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(body) > MAX_STATE_BYTES) throw new Error('state-size-limit')
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(body)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temp, path)
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

export function saveThreadState(directory, state) {
  return saveThreadJson(statePath(directory, state.threadId), state)
}

function cursorPath(directory, mode) {
  if (mode !== 'retry' && mode !== 'status') throw new Error('state-scope-invalid')
  return join(directory, `scan-${mode}.json`)
}

export async function readThreadScanCursor(directory, mode) {
  let file
  try {
    file = await open(
      cursorPath(directory, mode),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const info = await file.stat()
    if (!info.isFile() || info.size > 64) throw new Error('scan-cursor-invalid')
    const value = JSON.parse(await file.readFile('utf8'))
    if (value !== null && (typeof value !== 'string' || !CODEX_UUID.test(value)))
      throw new Error('scan-cursor-invalid')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally {
    await file?.close()
  }
}

export function saveThreadScanCursor(directory, mode, cursor) {
  return saveThreadJson(cursorPath(directory, mode), cursor)
}

export async function pageThreadStates(directory, { after = null, limit = MAX_SCAN } = {}) {
  let ids
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    ids = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith('.json') &&
          CODEX_UUID.test(entry.name.slice(0, -5)),
      )
      .map((entry) => entry.name.slice(0, -5))
      .sort()
  } catch (error) {
    if (error.code === 'ENOENT') return { ids: [], total: 0, hasMore: false }
    throw error
  }
  const start = after === null ? 0 : ids.findIndex((id) => id > after)
  const offset = start < 0 ? 0 : start
  return {
    ids: ids.slice(offset, offset + limit),
    total: ids.length,
    hasMore: offset + limit < ids.length,
  }
}

async function reclaim(lock) {
  try {
    if (Date.now() - (await lstat(lock)).mtimeMs < LOCK_STALE_MS) return
    const moved = `${lock}.${randomUUID()}.stale`
    await rename(lock, moved)
    await rm(moved, { recursive: true, force: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function withThreadStateLock(directory, run, key = 'retry') {
  if (
    !['retry', 'status', 'upload', 'activation'].includes(key) &&
    !CODEX_UUID.test(key.replace(/^watch-/, ''))
  )
    throw new Error('state-scope-invalid')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const lock = join(directory, `.lock-${key}`)
  const owner = join(lock, 'owner')
  const token = randomUUID()
  const until = Date.now() + 1_500
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 })
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      await reclaim(lock)
      if (Date.now() >= until) return { reason: 'busy' }
      await sleep(50)
    }
  }
  try {
    const file = await open(owner, 'wx', 0o600)
    try {
      await file.writeFile(token)
    } finally {
      await file.close()
    }
    return await run()
  } finally {
    if ((await readFile(owner, 'utf8').catch(() => null)) === token) {
      await rm(lock, { recursive: true, force: true })
    }
  }
}
