// why(invariant): registers no hooks, tools or permission handlers; any of them makes the runtime demand a permission grant
import { joinSession } from '@github/copilot-sdk/extension'
import { createUsageEmitter } from '../../scripts/copilot-usage.mjs'
import { TOKENSCOPE_DIR } from '../../scripts/copilot-emit.mjs'
import { createToolEventFeed } from '../../scripts/work-feed.mjs'
import { markCaptured } from '../../scripts/copilot-capture-marker.mjs'

const log = (msg) => process.stderr.write(`[tokenscope-usage] ${msg}\n`)
const emitter = createUsageEmitter({ log })

const session = await joinSession({})
emitter.attach(session.sessionId)
// why(invariant): only a session this extension really sends (not one it shadows for the forwarder) is marked, so the forwarder skips exactly the sessions that are counted here.
if (emitter.mode === 'send') markCaptured(session.sessionId)
let cwd = process.cwd()
const work = createToolEventFeed({
  tool: 'copilot-cli',
  dir: TOKENSCOPE_DIR,
  getSessionId: () => session.sessionId,
  getCwd: () => cwd,
  log,
})
session.on((event) => {
  try {
    emitter.onEvent(event)
  } catch (err) {
    log(err?.message ?? String(err))
  }
  try {
    if (event?.type === 'session.context_changed' && typeof event.data?.cwd === 'string' && event.data.cwd) cwd = event.data.cwd
    work.onEvent(event)
  } catch (err) {
    log(err?.message ?? String(err))
  }
})
process.once('SIGTERM', () => {
  // why(invariant): the session's end (the Review rule, unsent stretches) runs once, before the usage spool closes, and is capped so it never holds the exit.
  Promise.race([work.end(), new Promise((r) => setTimeout(r, 6000))])
    .catch(() => {})
    .then(() => emitter.close())
    .finally(() => process.exit(0))
})
emitter.flush().catch(() => {})
work.start().catch(() => {})
