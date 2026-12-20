// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/work-rules.mjs. Re-generate with: npm run sync:copilot-plugin
export const SOURCE = 'detection'

export const ACTIVITY = {
  design: 'Design',
  development: 'Development',
  review: 'Review',
  rework: 'Rework',
  testing: 'Testing',
  release: 'Release',
  support: 'Support and operations',
  coordination: 'Coordination',
}

export const USE_CASE_ACTIVITY = {
  'new feature': ACTIVITY.development,
  'bug fix': ACTIVITY.development,
  refactor: ACTIVITY.development,
  'dependency update': ACTIVITY.development,
  'writing tests': ACTIVITY.development,
  docs: ACTIVITY.development,
  'PR review': ACTIVITY.review,
  'fixing review findings': ACTIVITY.rework,
  'fixing CI': ACTIVITY.rework,
  'running tests': ACTIVITY.testing,
  deploy: ACTIVITY.release,
  'release notes and changelog': ACTIVITY.release,
  publishing: ACTIVITY.release,
  'infrastructure change': ACTIVITY.support,
  'incident diagnosis': ACTIVITY.support,
  'alert or health check': ACTIVITY.support,
}

// why(security): detection reads branch names, commit subjects, file paths, labels and command names only; nothing here takes a prompt, code or file contents.
export const WORK_RULES = {
  workItem: {
    branchPatterns: [
      { pattern: '^(?:[A-Za-z][A-Za-z0-9_-]*/)*(\\d{1,8})(?:[-_/]|$)', kind: 'number' },
      { pattern: '^(?:[A-Za-z][A-Za-z0-9_-]*/)*([A-Z][A-Z0-9]{1,9}-\\d{1,8})(?:[-_/]|$)', kind: 'key' },
    ],
  },

  commands: [
    { pattern: '^gh\\s+pr\\s+(?:review|diff)\\b', activity: ACTIVITY.review, useCase: 'PR review' },
    {
      pattern:
        '^(?:gh\\s+pr\\s+(?:comment|ready|merge|edit|close|reopen)|gh\\s+issue\\s+(?:comment|create|edit|close|reopen)|glab\\s+mr\\s+(?:note|merge|update|close|reopen)|glab\\s+issue\\s+(?:note|create|update|close|reopen))\\b',
      activity: ACTIVITY.coordination,
    },
    {
      pattern: '^gh\\s+api\\b[^\\n]*(?:addPullRequestReviewThreadReply|resolveReviewThread|/pulls/\\d+/comments/\\d+/replies)',
      activity: ACTIVITY.coordination,
    },
    {
      pattern: '^gh\\s+run\\s+view\\b[^\\n]*\\s--log(?:-failed)?\\b',
      activity: ACTIVITY.support,
      useCase: 'incident diagnosis',
      checkRun: true,
    },
    {
      pattern: '^(?:(?:kubectl|docker|podman)\\s+logs|az\\s+(?:\\S+\\s+){1,3}logs?)\\b',
      activity: ACTIVITY.support,
      useCase: 'incident diagnosis',
    },
    {
      pattern: '^(?:curl|wget|http)\\b[^\\n]*/(?:api/)?(?:health|healthz|healthcheck|readyz|livez)\\b',
      activity: ACTIVITY.support,
      useCase: 'alert or health check',
    },
    {
      pattern:
        '^(?:npm\\s+(?:run\\s+)?test|npm\\s+t|pnpm\\s+(?:run\\s+)?test|yarn\\s+(?:run\\s+)?test|npx\\s+(?:vitest|jest|playwright\\s+test)|vitest|jest|pytest|python3?\\s+-m\\s+pytest|go\\s+test|cargo\\s+(?:test|nextest)|playwright\\s+test|dotnet\\s+test|mvn\\s+(?:\\S+\\s+)*test|(?:\\.\\/)?gradlew?\\s+(?:\\S+\\s+)*test|bundle\\s+exec\\s+rspec|rspec|phpunit)\\b',
      activity: ACTIVITY.testing,
      useCase: 'running tests',
      checkRun: true,
    },
    {
      pattern: '^(?:gh\\s+(?:pr\\s+checks|run\\s+(?:view|watch)))\\b',
      checkRun: true,
    },
    { pattern: '^gh\\s+release\\s+create\\b', activity: ACTIVITY.release, useCase: 'publishing' },
    { pattern: '^(?:npm|pnpm|yarn)\\s+publish\\b', activity: ACTIVITY.release, useCase: 'publishing' },
    { pattern: '^gh\\s+workflow\\s+run\\s+\\S*deploy', activity: ACTIVITY.release, useCase: 'deploy' },
    {
      pattern:
        '^(?:helm\\s+(?:upgrade|install)|terraform\\s+apply|tofu\\s+apply|az\\s+deployment|azd\\s+(?:up|deploy)|kubectl\\s+(?:apply|rollout)|docker\\s+push|serverless\\s+deploy|sam\\s+deploy|cdk\\s+deploy|vercel\\s+--prod|fly\\s+deploy|firebase\\s+deploy)\\b',
      activity: ACTIVITY.release,
      useCase: 'deploy',
    },
    // why(invariant): a build is source work with no activity of its own, so it takes the use case the commit, branch, files or labels give, as an edit does.
    {
      pattern:
        '^(?:(?:npm|pnpm|yarn)\\s+(?:run\\s+)?(?:build|compile)|npx\\s+(?:tsc|vite\\s+build|nuxt\\s+build|next\\s+build)|tsc|cargo\\s+(?:build|check)|go\\s+build|dotnet\\s+build|mvn\\s+(?:\\S+\\s+)*(?:compile|package)|(?:\\.\\/)?gradlew?\\s+(?:\\S+\\s+)*(?:build|assemble))\\b',
      build: true,
    },
  ],

  commit: {
    commandPattern: '^git\\s+(?:-\\S+\\s+)*commit\\b',
    prefixes: [
      { pattern: '^(?:chore|build)\\(deps(?:-dev)?\\)!?:', useCase: 'dependency update' },
      { pattern: '^feat(?:\\([^)]*\\))?!?:', useCase: 'new feature' },
      { pattern: '^fix(?:\\([^)]*\\))?!?:', useCase: 'bug fix' },
      { pattern: '^refactor(?:\\([^)]*\\))?!?:', useCase: 'refactor' },
      { pattern: '^docs(?:\\([^)]*\\))?!?:', useCase: 'docs' },
      { pattern: '^test(?:s)?(?:\\([^)]*\\))?!?:', useCase: 'writing tests' },
    ],
  },

  branchPrefixes: [
    { pattern: '^(?:feat|feature)/', useCase: 'new feature' },
    { pattern: '^(?:fix|bugfix|hotfix)/', useCase: 'bug fix' },
    { pattern: '^(?:deps|dependabot|renovate)/', useCase: 'dependency update' },
    { pattern: '^docs?/', useCase: 'docs' },
    { pattern: '^refactor/', useCase: 'refactor' },
    { pattern: '^test(?:s)?/', useCase: 'writing tests' },
  ],

  files: [
    {
      useCase: 'writing tests',
      pattern: '(?:^|/)(?:tests?|__tests__|spec|e2e)/|\\.(?:test|spec)\\.[A-Za-z0-9]+$|(?:^|/)test_[^/]+\\.py$|_test\\.go$',
    },
    { useCase: 'docs', pattern: '(?:^|/)docs?/|\\.(?:md|mdx|rst|adoc)$|(?:^|/)(?:README|CHANGELOG|LICENSE)[^/]*$' },
    {
      useCase: 'infrastructure change',
      pattern:
        '(?:^|/)(?:infra|infrastructure|terraform|helm|k8s|deploy)/|^\\.github/(?:workflows|actions)/|^\\.gitlab-ci\\.yml$|^azure-pipelines[^/]*\\.ya?ml$|(?:^|/)Dockerfile[^/]*$|\\.(?:tf|bicep)$',
    },
  ],

  labels: [
    { pattern: '^(?:bug|defect|fix)$', useCase: 'bug fix' },
    { pattern: '^(?:enhancement|feature|feat|new feature)$', useCase: 'new feature' },
    { pattern: '^(?:dependencies|dependency|deps)$', useCase: 'dependency update' },
    { pattern: '^(?:documentation|docs)$', useCase: 'docs' },
    { pattern: '^refactor(?:ing)?$', useCase: 'refactor' },
    { pattern: '^(?:test|tests|testing)$', useCase: 'writing tests' },
    { pattern: '^(?:infrastructure|infra|ci)$', useCase: 'infrastructure change' },
  ],

  editTools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'create', 'write', 'str_replace', 'str_replace_editor', 'apply_patch', 'multi_edit'],
  shellTools: ['Bash', 'bash', 'powershell', 'shell', 'sh', 'zsh'],
  readTools: ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'view', 'grep', 'rg', 'glob', 'ls', 'read', 'read_file', 'list_dir'],
  // why(invariant): tools that change nothing and say nothing about the work (Copilot's and Claude Code's own bookkeeping); every other tool a session uses counts as other work, so only a session that did nothing but read can be a Review session.
  quietTools: ['report_intent', 'ask_user', 'skill', 'read_bash', 'stop_bash', 'list_bash', 'fetch_copilot_cli_documentation', 'TodoWrite', 'AskUserQuestion', 'Skill', 'ToolSearch', 'EnterPlanMode', 'ExitPlanMode'],
  // why(invariant): a shell command that only reads or searches; applied per command segment, and a command with a redirect, -delete or -exec is never one (see isReadOnlyCommand).
  readOnlyCommands: [
    '^(?:ls|cat|head|tail|less|more|grep|egrep|fgrep|rg|fd|find|wc|tree|pwd|stat|file|which|type|basename|dirname|realpath|du|df|echo|printf|true|test|date|uname|whoami|env|printenv|sort|uniq|cut|tr|diff|cmp|jq|awk|nl|read|xargs\\s+(?:-\\S+\\s+)*(?:grep|egrep|rg|cat|head|tail|wc|ls|file|stat))\\b',
    // why(invariant): sed prints unless told to edit in place, so only -i or --in-place makes it a writer.
    '^sed\\b(?![^\\n]*\\s(?:-[a-zA-Z]*i|--in-place))',
    // why(invariant): shell structure carries no work of its own (a loop header, a test, a block end); the commands inside it are separate segments and are judged on their own.
    '^(?:\\[|\\[\\[)\\s',
    '^(?:done|fi|esac|then|else|do|\\{|\\})$',
    '^for\\s+[A-Za-z_][A-Za-z0-9_]*\\s+in\\b',
    '^command\\s+-[vV]\\b',
    '^\\S+\\s+--version$',
    '^git\\s+(?:(?:-[cC]\\s+\\S+|-(?![cC]\\s)\\S+)\\s+)*(?:log|show|diff|status|blame|ls-files|ls-tree|grep|rev-parse|rev-list|describe|shortlog|cat-file|config\\s+--get|reflog|merge-base|name-rev|for-each-ref|show-ref|branch\\s+--show-current)\\b',
    '^gh\\s+(?:pr|issue|repo|run|workflow|release|label)\\s+(?:view|list|status|diff|checks)\\b',
  ],

  limits: {
    commandChars: 400,
    branchChars: 200,
    subjectChars: 200,
    filesPerCommit: 200,
    itemsKept: 24,
    labelsPerItem: 20,
  },
}

// why(security): organisation rules are exact, prefix or glob only and a glob runs through a linear-time matcher (no regular expression), so no rule an admin writes can hang a client.

export const RULE_FIELDS = ['tool', 'command', 'path', 'branch', 'commit']
export const MATCH_TYPES = ['exact', 'prefix', 'glob']
export const MAX_RULES = 200
export const MAX_PATTERN = 200
const MAX_LABEL = 120
const MAX_VALUE = 400

export function sanitizeRules(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    if (!RULE_FIELDS.includes(r.field) || !MATCH_TYPES.includes(r.match_type)) continue
    if (typeof r.pattern !== 'string' || !r.pattern || r.pattern.length > MAX_PATTERN) continue
    if (typeof r.activity !== 'string' || !r.activity.trim() || r.activity.length > MAX_LABEL) continue
    const useCase = typeof r.use_case === 'string' && r.use_case.trim() && r.use_case.length <= MAX_LABEL ? r.use_case : null
    out.push({ field: r.field, match_type: r.match_type, pattern: r.pattern, activity: r.activity, use_case: useCase })
    if (out.length >= MAX_RULES) break
  }
  return out
}

const tokenCache = new Map()

function tokens(pattern) {
  let t = tokenCache.get(pattern)
  if (t) return t
  t = []
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        while (pattern[i + 1] === '*') i++
        t.push({ k: 'globstar' })
      } else t.push({ k: 'star' })
    } else if (c === '?') t.push({ k: 'one' })
    else t.push({ k: 'lit', c })
  }
  if (tokenCache.size > 500) tokenCache.clear()
  tokenCache.set(pattern, t)
  return t
}

// why(invariant): in a path `*` and `?` stop at a slash and `**` crosses them (`**/x` also matches `x`, but only at the start or after a slash, so `**/x/**` never matches `notx/`); in every other field a slash is an ordinary character.
export function globMatch(pattern, value, { pathLike = false } = {}) {
  const t = tokens(pattern)
  const m = t.length
  let cur = new Uint8Array(m + 1)
  const close = (set, atBoundary) => {
    for (let i = 0; i < m; i++) {
      if (!set[i]) continue
      if (t[i].k === 'star' || t[i].k === 'globstar') set[i + 1] = 1
      if (pathLike && atBoundary && t[i].k === 'globstar' && t[i + 1]?.k === 'lit' && t[i + 1].c === '/') set[i + 2] = 1
    }
  }
  cur[0] = 1
  close(cur, true)
  for (const ch of value) {
    const next = new Uint8Array(m + 1)
    const slash = pathLike && ch === '/'
    for (let i = 0; i < m; i++) {
      if (!cur[i]) continue
      const k = t[i].k
      if (k === 'lit') {
        if (t[i].c === ch) next[i + 1] = 1
      } else if (k === 'one') {
        if (!slash) next[i + 1] = 1
      } else if (k === 'star') {
        if (!slash) next[i] = 1
      } else next[i] = 1
    }
    close(next, slash)
    cur = next
  }
  return cur[m] === 1
}

export function matchPattern(matchType, pattern, value, pathLike = false) {
  if (typeof value !== 'string' || !value) return false
  const v = value.length > MAX_VALUE ? value.slice(0, MAX_VALUE) : value
  if (matchType === 'exact') return v === pattern
  if (matchType === 'prefix') return v.startsWith(pattern)
  return globMatch(pattern, v, { pathLike })
}

export function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
}

// why(invariant): the first rule, in the organisation's order, that matches any fact of its field wins; `facts` holds `tool` (a name), `commands` (the shell command's segments), `path`, `branch` and `commit` (the subject of a commit made now), and a missing fact matches nothing.
export function evaluateRules(rules, facts) {
  if (!Array.isArray(rules) || !rules.length) return null
  for (const r of rules) {
    let hit
    if (r.field === 'command') {
      hit = (facts.commands ?? []).some((seg) => matchPattern(r.match_type, r.pattern, seg))
    } else if (r.field === 'tool') {
      hit = typeof facts.tool === 'string' && matchPattern(r.match_type, r.pattern.toLowerCase(), facts.tool.toLowerCase())
    } else if (r.field === 'path') {
      hit = matchPattern(r.match_type, r.pattern, normalizePath(facts.path), true)
    } else {
      hit = matchPattern(r.match_type, r.pattern, facts[r.field])
    }
    if (hit) return { activity: r.activity, useCase: r.use_case ?? null }
  }
  return null
}
