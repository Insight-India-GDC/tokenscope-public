import { constants } from 'node:fs'
import { lstat, open, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { CODEX_UUID } from './codex-thread-source.mjs'
import { withThreadStateLock } from './codex-thread-store.mjs'

const pathFor = (directory) => join(directory, 'active-cutover')
const retiredPath = (directory, cutover) => join(directory, `retired-${cutover}`)

async function wasRetired(directory, cutover) {
  try {
    await lstat(retiredPath(directory, cutover))
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export async function readActiveCutover(directory) {
  let file
  try {
    file = await open(pathFor(directory), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== 36 || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)))
      throw new Error('invalid-active-cutover')
    const value = await file.readFile('utf8')
    if (!CODEX_UUID.test(value)) throw new Error('invalid-active-cutover')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally {
    await file?.close()
  }
}

// why(invariant): the active-cutover file is created once, exclusively, when the cutover is activated, so its modification time is the activation time.
export async function readCutoverActivatedAt(directory) {
  try {
    const stat = await lstat(pathFor(directory))
    return stat.isFile() ? stat.mtimeMs : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function setCutover(directory, cutover, activate) {
  if (!CODEX_UUID.test(cutover)) throw new Error('invalid-active-cutover')
  return withThreadStateLock(directory, async () => {
    const current = await readActiveCutover(directory)
    if (current && current !== cutover) return { reason: 'different-cutover-active' }
    if (activate && !current) {
      if (await wasRetired(directory, cutover)) return { reason: 'cutover-retired' }
      const file = await open(pathFor(directory), 'wx', 0o600)
      try {
        await file.writeFile(cutover)
        await file.sync()
      } finally {
        await file.close()
      }
    } else if (!activate && current) {
      // why(invariant): a retired ID must not resume reading from an old checkpoint after native telemetry restarts.
      await rename(pathFor(directory), retiredPath(directory, cutover))
    }
    return { active: activate }
  }, 'activation')
}

export function saveWhileActive(directory, cutover, save) {
  return withThreadStateLock(directory, async () => {
    if (await readActiveCutover(directory) !== cutover) return { reason: 'cutover-inactive' }
    await save()
    return { saved: true }
  }, 'activation')
}
