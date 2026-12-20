// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/work-detect.mjs. Re-generate with: npm run sync:copilot-plugin
import { WORK_RULES, SOURCE, ACTIVITY, USE_CASE_ACTIVITY, evaluateRules } from './work-rules.mjs'

// why(security): the engine input type is closed. It has no field for a prompt, code or file contents, and normalizeEvent drops every other key.

const STATE_VERSION = 1
// why(invariant): the feed makes an edit inside the session's folder relative, so a path still absolute (POSIX, Windows drive or share), home-relative or climbing out with `..` is outside the checkout.
const OUTSIDE_CHECKOUT = /^(?:[/\\~]|[A-Za-z]:[/\\]|\.\.(?:[/\\]|$))/
// why(invariant): a path outside the session's checkout is no source work and is matched by no organisation path rule, so a note or scratch file never opens a label.
export function insideCheckout(path) {
  return typeof path === 'string' && path !== '' && !OUTSIDE_CHECKOUT.test(path)
}
const compiled = new WeakMap()

function rx(pattern, flags = '') {
  return new RegExp(pattern, flags)
}

function compile(rules) {
  let c = compiled.get(rules)
  if (c) return c
  c = {
    branch: rules.workItem.branchPatterns.map((p) => ({ re: rx(p.pattern), kind: p.kind })),
    commands: rules.commands.map((r) => ({ ...r, re: rx(r.pattern) })),
    commitCommand: rx(rules.commit.commandPattern),
    prefixes: rules.commit.prefixes.map((p) => ({ ...p, re: rx(p.pattern, 'i') })),
    branchPrefixes: rules.branchPrefixes.map((p) => ({ ...p, re: rx(p.pattern, 'i') })),
    files: rules.files.map((p) => ({ ...p, re: rx(p.pattern, 'i') })),
    labels: rules.labels.map((p) => ({ ...p, re: rx(p.pattern, 'i') })),
    readOnly: rules.readOnlyCommands.map((p) => rx(p)),
    edit: new Set(rules.editTools),
    shell: new Set(rules.shellTools),
  }
  compiled.set(rules, c)
  return c
}

export function emptyState() {
  return {
    v: STATE_VERSION,
    activity: null,
    item: null,
    useCase: null,
    key: null,
    head: null,
    stop: null,
    reviewed: {},
    failed: {},
    commitUse: {},
    filesUse: {},
  }
}

export function sanitizeState(raw) {
  const s = emptyState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== STATE_VERSION) return s
  for (const k of ['activity', 'item', 'useCase', 'key', 'head']) if (typeof raw[k] === 'string') s[k] = raw[k].slice(0, 300)
  if (raw.stop === 'overruled' || raw.stop === 'off') s.stop = raw.stop
  for (const k of ['reviewed', 'failed']) {
    if (raw[k] && typeof raw[k] === 'object') for (const [i, v] of Object.entries(raw[k])) if (v === true) s[k][i.slice(0, 200)] = true
  }
  for (const k of ['commitUse', 'filesUse']) {
    if (raw[k] && typeof raw[k] === 'object') {
      for (const [i, v] of Object.entries(raw[k])) if (typeof v === 'string' && v in USE_CASE_ACTIVITY) s[k][i.slice(0, 200)] = v
    }
  }
  return s
}

function remember(map, key, value, max) {
  delete map[key]
  map[key] = value
  const keys = Object.keys(map)
  for (const old of keys.slice(0, Math.max(0, keys.length - max))) delete map[old]
}

function str(v, max) {
  return typeof v === 'string' && v.length ? v.slice(0, max) : null
}

export function normalizeEvent(raw, rules = WORK_RULES) {
  if (!raw || typeof raw !== 'object') return null
  const lim = rules.limits
  const kind = ['command', 'edit', 'read', 'other'].includes(raw.kind) ? raw.kind : null
  if (!kind) return null
  const git = raw.git && typeof raw.git === 'object' ? raw.git : {}
  const commitIn = git.commit && typeof git.commit === 'object' ? git.commit : null
  const sha = commitIn ? str(commitIn.sha, 64) : null
  const commit = sha
    ? {
        sha,
        subject: str(commitIn.subject, lim.subjectChars) ?? '',
        files: (Array.isArray(commitIn.files) ? commitIn.files : [])
          .filter((f) => typeof f === 'string' && f)
          .slice(0, lim.filesPerCommit + 1)
          .map((f) => f.slice(0, 300)),
      }
    : null
  return {
    kind,
    tool: str(raw.tool, 60),
    path: kind === 'edit' || kind === 'read' ? str(raw.path, 300) : null,
    command: kind === 'command' ? str(raw.command, lim.commandChars) : null,
    failed: raw.failed === true,
    branch: str(git.branch, lim.branchChars),
    repo: str(git.repo, 100)?.toLowerCase() ?? null,
    prHead: str(git.prHead, lim.branchChars),
    labels: (Array.isArray(git.labels) ? git.labels : [])
      .filter((l) => typeof l === 'string' && l)
      .slice(0, lim.labelsPerItem)
      .map((l) => l.slice(0, 80)),
    commit,
  }
}

function stripQuoted(command) {
  return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
}

// why(invariant): quoted text never splits a command and never makes it a reader; for matching a rule its words are kept without the quotes, so a quoted health URL or GraphQL mutation still matches, and the text never leaves the device.
export function commandSegments(command, { keepQuoted = false } = {}) {
  const quoted = []
  const masked = command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => {
    quoted.push(q.slice(1, -1))
    return `\u0001${quoted.length - 1}\u0001`
  })
  const restore = (s) =>
    s
      .split('\u0001')
      .map((part, i) => (i % 2 === 0 ? part : keepQuoted ? quoted[Number(part)] : '""'))
      .join('')
  return masked
    .split(/&&|\|\||;|\||\n/)
    .map((seg) => restore(seg))
    .map((seg) => {
      let s = seg.trim()
      for (;;) {
        const next = s
          .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '')
          .replace(/^(?:sudo|time|env|exec|command(?!\s+-[vV]\b))\s+/, '')
          .replace(/^(?:if|then|else|elif|do|while|until|!)\s+/, '')
          .replace(/^cd\s+\S+\s*$/, '')
          .trim()
        if (next === s) return s
        s = next
      }
    })
    .filter(Boolean)
}

export function classifyCommand(command, rules = WORK_RULES) {
  if (!command) return null
  const c = compile(rules)
  for (const seg of commandSegments(command, { keepQuoted: true })) {
    for (const r of c.commands) if (r.re.test(seg)) return r
  }
  return null
}

// why(invariant): true only when the command reads or searches and writes nothing: every segment is a reader, and there is no output redirect, -delete, -exec or tee anywhere, so `grep x > out` and `find . -delete` are other work.
export function isReadOnlyCommand(command, rules = WORK_RULES) {
  if (!command) return false
  const segs = commandSegments(command)
  if (!segs.length) return false
  const bare = stripQuoted(command).replace(/\d?>&\d|\d?>>?\s*\/dev\/null/g, '')
  if (/(?:^|[^<>=-])>|-delete\b|-exec(?:dir)?\b|\btee\b/.test(bare)) return false
  const c = compile(rules)
  return segs.every((seg) => c.readOnly.some((re) => re.test(seg)))
}

export function isCommitCommand(command, rules = WORK_RULES) {
  if (!command) return false
  const c = compile(rules)
  return commandSegments(command).some((seg) => c.commitCommand.test(seg))
}

export function workItemFromBranch(branch, repo, rules = WORK_RULES) {
  if (!branch || branch === 'HEAD') return null
  for (const { re, kind } of compile(rules).branch) {
    const m = re.exec(branch)
    if (!m) continue
    if (kind === 'key') return m[1]
    return repo ? `${repo}#${Number(m[1])}` : null
  }
  return null
}

function firstUseCase(list, text) {
  for (const r of list) if (r.re.test(text)) return r.useCase
  return null
}

function filesUseCase(files, c, max) {
  if (!files.length || files.length > max) return null
  for (const r of c.files) if (files.every((f) => r.re.test(f))) return r.useCase
  return null
}

function labelsUseCase(labels, c) {
  for (const l of labels) {
    const u = firstUseCase(c.labels, l)
    if (u) return u
  }
  return null
}

function clone(state) {
  return { ...state, reviewed: { ...state.reviewed }, failed: { ...state.failed }, commitUse: { ...state.commitUse }, filesUse: { ...state.filesUse } }
}

export function step(state0, raw, rules = WORK_RULES, orgRules = []) {
  const state = clone(sanitizeState(state0))
  if (state.stop) return { state, stretch: null }
  const ev = normalizeEvent(raw, rules)
  if (!ev) return { state, stretch: null }
  const c = compile(rules)
  const max = rules.limits.itemsKept
  const item = workItemFromBranch(ev.branch, ev.repo, rules) ?? workItemFromBranch(ev.prHead, ev.repo, rules)
  const rule = ev.kind === 'command' ? classifyCommand(ev.command, rules) : null
  const commit = ev.commit && !ev.failed && ev.commit.sha !== state.head ? ev.commit : null
  if (ev.commit) state.head = ev.commit.sha
  const bucket = item ?? ''

  if (rule?.checkRun) {
    if (ev.failed) remember(state.failed, bucket, true, max)
    else if (rule.activity === ACTIVITY.testing) delete state.failed[bucket]
  }
  if (rule?.activity === ACTIVITY.review) remember(state.reviewed, bucket, true, max)
  if (commit) {
    const u = firstUseCase(c.prefixes, commit.subject)
    if (u) remember(state.commitUse, bucket, u, max)
    const f = filesUseCase(commit.files, c, rules.limits.filesPerCommit)
    if (f) remember(state.filesUse, bucket, f, max)
    else delete state.filesUse[bucket]
  }
  const orgHit = orgRules.length
    ? evaluateRules(orgRules, {
        tool: ev.tool,
        commands: ev.command ? commandSegments(ev.command, { keepQuoted: true }) : [],
        path: insideCheckout(ev.path) ? ev.path : null,
        branch: ev.branch,
        commit: commit?.subject ?? null,
      })
    : null
  // why(invariant): a release command that failed shipped nothing, so it never opens a Release stretch that would read as delivered; the organisation's rules decide first, so a rule that calls the command something else still applies when it fails.
  if (ev.kind === 'command' && ev.failed && (orgHit ? orgHit.activity : rule?.activity) === ACTIVITY.release) return { state, stretch: null }

  // why(invariant): source work is an edit inside the session's checkout, a commit or a build; an edit outside it (notes, a scratch file) is not, so with no rule it says nothing about the work.
  const sourceWork = (ev.kind === 'edit' && !OUTSIDE_CHECKOUT.test(ev.path ?? '')) || !!commit || !!rule?.build
  let activity
  let useCase
  if (orgHit) {
    // why(invariant): the organisation's rules come first and replace the defaults for this event, so a rule can reclassify what the defaults would call Development as well as add what they never match.
    activity = orgHit.activity
    useCase = orgHit.useCase
  } else if (rule?.activity) {
    activity = rule.activity
    useCase = rule.useCase ?? null
  } else if (!sourceWork) {
    // why(invariant): nothing matched, so the work is unclassified from here, never a guess: a Testing or Release stretch ends at the next unmatched step instead of running on, and nothing is sent while nothing was classified before.
    if (state.activity === null) return { state, stretch: null }
    activity = null
    useCase = null
  } else if (commit && (state.reviewed[bucket] || state.failed[bucket])) {
    // why(invariant): work with no work item is classified the same way under its own bucket (spec: the work item is optional, and a team whose branches carry no issue number still sees its activity split); leaving an item changes the key, so its clearing stretch still goes.
    activity = ACTIVITY.rework
    useCase = state.failed[bucket] ? 'fixing CI' : 'fixing review findings'
  } else if (state.activity === ACTIVITY.rework && (state.item ?? '') === bucket) {
    // why(invariant): stays Rework, but still goes through the key check below, so a Rework stretch whose post failed is retried.
    activity = ACTIVITY.rework
    useCase = state.useCase
  } else {
    useCase =
      state.commitUse[bucket] ??
      firstUseCase(c.branchPrefixes, ev.branch ?? '') ??
      state.filesUse[bucket] ??
      labelsUseCase(ev.labels, c) ??
      null
    activity = (useCase && USE_CASE_ACTIVITY[useCase]) || ACTIVITY.development
  }

  const key = [activity ?? '', item ?? '', useCase ?? ''].join('\u0000')
  state.activity = activity
  state.item = item
  state.useCase = useCase
  if (key === state.key) return { state, stretch: null }
  state.key = key
  const stretch = { activity, source: SOURCE }
  if (item) stretch.work_item = item
  if (useCase) stretch.use_case = useCase
  return { state, stretch }
}

export function applyReply(state, result, sentKey = null) {
  const next = clone(sanitizeState(state))
  if (!result || result.applied !== false) return next
  if (result.reason === 'overruled') next.stop = 'overruled'
  else if (result.reason === 'source-off' || result.reason === 'opted-out') {
    next.stop = 'off'
    // why(invariant): the server stored nothing, so the key goes back to the last stretch it did store: refused work still looks unsent, and leaving that last item still sends its clearing stretch.
    next.key = typeof sentKey === 'string' ? sentKey : null
  }
  return next
}

export function releaseOffStop(state) {
  const next = clone(sanitizeState(state))
  if (next.stop === 'off') next.stop = null
  return next
}
