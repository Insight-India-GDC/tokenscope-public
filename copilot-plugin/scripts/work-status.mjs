// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/work-status.mjs. Re-generate with: npm run sync:copilot-plugin
import { getWorkSettings, putWorkSettings, readSettingsCache, resolveCredential, writeSettingsCache } from './work-client.mjs'
import { releaseAllOffStops } from './work-feed.mjs'

const SOURCES = ['assistant', 'detection']

export function parseSourceFlags(argv) {
  const out = {}
  for (const source of SOURCES) {
    const i = argv.indexOf(`--${source}`)
    if (i < 0) continue
    const v = argv[i + 1]
    if (v !== 'on' && v !== 'off') throw new Error(`--${source} takes on or off`)
    out[`${source}_off`] = v === 'off'
  }
  return Object.keys(out).length ? out : null
}

function describe(name, s) {
  if (!s.org_on) return `${name}: off for your organisation (an admin turns it on in Admin > Settings).`
  if (s.opted_out) return `${name}: on for your organisation, but you have turned it off for your own sessions.`
  return `${name}: on.`
}

export function workSourcesReport(settings) {
  if (!settings) return { known: false, message: 'Could not find out which work sources are on. Run /tokenscope:status again once TokenScope is reachable.' }
  return {
    known: true,
    assistant: { ...settings.assistant, message: describe('Assistant', settings.assistant) },
    detection: { ...settings.detection, message: describe('Detection', settings.detection) },
  }
}

export async function workSourcesStatus({ tool, dir, env = {}, argv = [], fetchImpl } = {}) {
  const cred = resolveCredential({ tool, dir, env })
  const preference = parseSourceFlags(argv)
  if (!cred.ok) return { ...workSourcesReport(readSettingsCache(dir, tool)), changed: false }
  const r = preference
    ? await putWorkSettings({ cred, preference, fetchImpl })
    : await getWorkSettings({ cred, fetchImpl })
  if (r.ok) {
    writeSettingsCache(dir, tool, r.settings, cred.instanceId)
    // why(invariant): a choice saved here applies to sessions already running, so their stops from an earlier off or opt-out are released; an overruled stop stays.
    if (preference) await releaseAllOffStops(dir)
    return { ...workSourcesReport(r.settings), changed: !!preference }
  }
  const cached = readSettingsCache(dir, tool)
  return { ...workSourcesReport(cached), changed: false, ...(preference ? { error: `Could not save your choice (${r.reason}). Run it again once TokenScope is reachable.` } : {}) }
}
