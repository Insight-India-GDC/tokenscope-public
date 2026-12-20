// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyReply,
  classifyCommand,
  commandSegments,
  emptyState,
  isCommitCommand,
  normalizeEvent,
  releaseOffStop,
  sanitizeState,
  step,
  workItemFromBranch,
} from '../../../plugin/scripts/work-detect.mjs'
import { ACTIVITY, USE_CASE_ACTIVITY, WORK_RULES } from '../../../plugin/scripts/work-rules.mjs'

const REPO = 'widgets'
const cmd = (command: string, branch: string, extra: Record<string, unknown> = {}) => ({
  kind: 'command',
  command,
  git: { branch, repo: REPO, ...extra },
})
const commit = (subject: string, files: string[] = ['src/a.ts'], sha = 'c1') => ({ sha, subject, files })
const edit = (branch: string, extra: Record<string, unknown> = {}) => ({ kind: 'edit', path: 'src/a.ts', git: { branch, repo: REPO, ...extra } })

function run(events: Array<Record<string, unknown>>) {
  let state: unknown = emptyState()
  const sent: Array<Record<string, unknown>> = []
  for (const ev of events) {
    const r = step(state, ev)
    state = r.state
    if (r.stretch) sent.push(r.stretch)
  }
  return { state, sent }
}

describe('work item from the branch', () => {
  it.each([
    ['feat/1566-x', 'widgets#1566'],
    ['fix/1570-y', 'widgets#1570'],
    ['1566-z', 'widgets#1566'],
    ['feature/PROJ-42-thing', 'PROJ-42'],
    ['user/feat/1566-x', 'widgets#1566'],
    ['main', null],
    ['deps/weekly-2026-50', null],
    ['HEAD', null],
  ])('%s', (branch, item) => {
    expect(workItemFromBranch(branch, REPO)).toBe(item)
  })

  it('needs a repo name for a bare number', () => {
    expect(workItemFromBranch('feat/1566-x', null)).toBeNull()
  })
})

describe('commands', () => {
  it.each([
    ['gh pr review 12 --approve', ACTIVITY.review],
    ['gh pr diff 12', ACTIVITY.review],
    ['npm test', ACTIVITY.testing],
    ['npx vitest run tests/unit', ACTIVITY.testing],
    ['pytest -q', ACTIVITY.testing],
    ['go test ./...', ACTIVITY.testing],
    ['cargo test', ACTIVITY.testing],
    ['npx jest', ACTIVITY.testing],
    ['playwright test', ACTIVITY.testing],
    ['dotnet test', ACTIVITY.testing],
    ['mvn -q test', ACTIVITY.testing],
    ['./gradlew test', ACTIVITY.testing],
    ['gradle test', ACTIVITY.testing],
    ['cd app && npm run test', ACTIVITY.testing],
    ['FOO=1 pytest', ACTIVITY.testing],
    ['gh workflow run deploy.yml -f environment=demo', ACTIVITY.release],
    ['gh release create v1', ACTIVITY.release],
    ['npm publish', ACTIVITY.release],
    ['helm upgrade x y', ACTIVITY.release],
    ['terraform apply', ACTIVITY.release],
    ['az deployment group create', ACTIVITY.release],
    ['kubectl apply -f x.yml', ACTIVITY.release],
    ['ls -la', null],
    ['git commit -m "npm test"', null],
  ])('%s', (command, activity) => {
    expect(classifyCommand(command)?.activity ?? null).toBe(activity)
  })

  it('looks at the command name, never inside a quoted message', () => {
    expect(commandSegments('git commit -m "a && npm test"')).toEqual(['git commit -m ""'])
    expect(isCommitCommand('git add . && git commit -m "x"')).toBe(true)
    expect(isCommitCommand('git status')).toBe(false)
  })
})

describe('the acceptance examples', () => {
  it('feat/1566-x then running the tests is Testing on <repo>#1566 from detection', () => {
    const { sent } = run([cmd('npm test', 'feat/1566-x')])
    expect(sent).toEqual([{ activity: 'Testing', work_item: 'widgets#1566', use_case: 'running tests', source: 'detection' }])
  })

  it('a fix: commit on fix/1570-x is Development / bug fix on <repo>#1570', () => {
    const { sent } = run([cmd('git commit -m "fix: it"', 'fix/1570-x', { commit: commit('fix: it') })])
    expect(sent).toEqual([{ activity: 'Development', work_item: 'widgets#1570', use_case: 'bug fix', source: 'detection' }])
  })

  it('a chore(deps): commit is a dependency update', () => {
    const { sent } = run([cmd('git commit -m x', 'feat/1566-x', { commit: commit('chore(deps): bump vitest') })])
    expect(sent[0]).toMatchObject({ activity: 'Development', use_case: 'dependency update' })
  })

  it.each([
    ['feat: add a thing', 'new feature'],
    ['refactor(core): tidy', 'refactor'],
    ['docs: explain', 'docs'],
    ['test: cover it', 'writing tests'],
    ['build(deps-dev): bump', 'dependency update'],
  ])('commit prefix %s', (subject, useCase) => {
    const { sent } = run([cmd('git commit -m x', 'work/1566-x', { commit: commit(subject) })])
    expect(sent[0].use_case).toBe(useCase)
  })

  it('falls through to the branch prefix, then the files, then the labels', () => {
    expect(run([edit('deps/1566-bump')]).sent[0].use_case).toBe('dependency update')
    expect(run([cmd('git commit -m x', '1566-x', { commit: commit('wip', ['tests/unit/a.test.ts']) })]).sent[0].use_case).toBe('writing tests')
    expect(run([cmd('git commit -m x', '1566-x', { commit: commit('wip', ['docs/a.md', 'README.md']) })]).sent[0].use_case).toBe('docs')
    expect(run([edit('1566-x', { labels: ['enhancement'] })]).sent[0].use_case).toBe('new feature')
    expect(run([edit('1566-x')]).sent[0].use_case).toBeUndefined()
  })

  it('a commit touching only infra or CI config is Support and operations / infrastructure change', () => {
    const { sent } = run([cmd('git commit -m x', '1566-x', { commit: commit('wip', ['infra/main.tf', '.github/workflows/ci.yml']) })])
    expect(sent[0]).toMatchObject({ activity: 'Support and operations', use_case: 'infrastructure change' })
  })

  it('an infrastructure commit keeps its classification on the next event with the same head', () => {
    const infra = commit('wip', ['infra/main.tf', '.github/workflows/ci.yml'])
    const { sent } = run([
      cmd('git commit -m x', '1566-x', { commit: infra }),
      edit('1566-x', { commit: infra }),
      edit('1566-x'),
    ])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ activity: 'Support and operations', use_case: 'infrastructure change' })
  })

  it('a later commit that matches no file rule drops the earlier file classification', () => {
    const { sent } = run([
      cmd('git commit -m x', '1566-x', { commit: commit('wip', ['infra/main.tf'], 'c1') }),
      cmd('git commit -m y', '1566-x', { commit: commit('wip', ['tests/a.test.ts', 'src/a.ts'], 'c2') }),
    ])
    expect(sent.at(-1)).toMatchObject({ activity: 'Development' })
    expect(sent.at(-1)?.use_case).toBeUndefined()
  })

  it('a failed release command opens no Release stretch', () => {
    const { sent } = run([edit('1566-x'), { ...cmd('terraform apply', '1566-x'), failed: true }])
    expect(sent).toHaveLength(1)
    expect(sent[0].activity).toBe('Development')
  })

  it("a failed release command still follows the organisation's rule that calls it something else", () => {
    const ops = [{ field: 'command', match_type: 'prefix', pattern: 'terraform apply', activity: 'Support and operations', use_case: null }]
    const failed = step(emptyState(), { ...cmd('terraform apply', '1566-x'), failed: true }, WORK_RULES, ops)
    expect(failed.stretch).toMatchObject({ activity: 'Support and operations' })
    const toRelease = [{ field: 'command', match_type: 'prefix', pattern: 'make ship', activity: 'Release', use_case: null }]
    expect(step(emptyState(), { ...cmd('make ship', '1566-x'), failed: true }, WORK_RULES, toRelease).stretch).toBeNull()
    const docsRelease = [{ field: 'path', match_type: 'glob', pattern: 'src/**', activity: 'Release', use_case: null }]
    expect(step(emptyState(), { ...edit('1566-x'), failed: true }, WORK_RULES, docsRelease).stretch).toMatchObject({ activity: 'Release' })
  })

  it('a commit mixing tests and code does not claim writing tests', () => {
    const { sent } = run([cmd('git commit -m x', '1566-x', { commit: commit('wip', ['tests/a.test.ts', 'src/a.ts']) })])
    expect(sent[0].use_case).toBeUndefined()
  })

  it('review then a commit is Rework on the same work item', () => {
    const { sent } = run([
      cmd('gh pr review 3', 'feat/1566-x'),
      cmd('git commit -m "fix: finding"', 'feat/1566-x', { commit: commit('fix: finding') }),
    ])
    expect(sent.map((s) => [s.activity, s.use_case, s.work_item])).toEqual([
      ['Review', 'PR review', 'widgets#1566'],
      ['Rework', 'fixing review findings', 'widgets#1566'],
    ])
  })

  it('a failed test run then a commit is Rework fixing CI; a green run clears it', () => {
    const failing = run([
      { ...cmd('npm test', 'feat/1566-x'), failed: true },
      cmd('git commit -m "fix: ci"', 'feat/1566-x', { commit: commit('fix: ci') }),
    ])
    expect(failing.sent.map((s) => [s.activity, s.use_case])).toEqual([
      ['Testing', 'running tests'],
      ['Rework', 'fixing CI'],
    ])
    const green = run([
      { ...cmd('npm test', 'feat/1566-x'), failed: true },
      cmd('npm test', 'feat/1566-x'),
      cmd('git commit -m "feat: x"', 'feat/1566-x', { commit: commit('feat: x') }),
    ])
    expect(green.sent.at(-1)).toMatchObject({ activity: 'Development', use_case: 'new feature' })
  })

  it('gh pr checks that fails marks the work item as failing', () => {
    const { sent } = run([
      { ...cmd('gh pr checks 3', 'feat/1566-x'), failed: true },
      cmd('git commit -m x', 'feat/1566-x', { commit: commit('wip') }),
    ])
    expect(sent.at(-1)).toMatchObject({ activity: 'Rework', use_case: 'fixing CI' })
  })

  it('work after a rework commit stays in the rework stretch', () => {
    const { sent } = run([
      cmd('gh pr review 3', 'feat/1566-x'),
      cmd('git commit -m x', 'feat/1566-x', { commit: commit('fix: a') }),
      { kind: 'edit', git: { branch: 'feat/1566-x', repo: REPO } },
      edit('feat/1566-x'),
    ])
    expect(sent.map((s) => s.activity)).toEqual(['Review', 'Rework'])
  })

  it('a deploy on a work item is Release', () => {
    const { sent } = run([cmd('gh workflow run deploy.yml', 'feat/1566-x')])
    expect(sent[0]).toMatchObject({ activity: 'Release', use_case: 'deploy', work_item: 'widgets#1566' })
  })

  it('sends nothing while nothing changed', () => {
    const { sent } = run([
      edit('feat/1566-x'),
      { kind: 'edit', git: { branch: 'feat/1566-x', repo: REPO } },
      edit('feat/1566-x'),
      edit('feat/1566-x'),
    ])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ activity: 'Development', work_item: 'widgets#1566' })
  })

  it('classifies ordinary work off any work item, with no work item on the stretch', () => {
    expect(run([edit('main'), { kind: 'edit', git: { branch: 'main', repo: REPO } }]).sent).toEqual([
      { activity: 'Development', source: 'detection' },
    ])
  })

  it('moves off a stale activity with no work item: a test run, then an edit, is Testing then Development', () => {
    expect(run([cmd('npm test', 'main'), { kind: 'edit', git: { branch: 'main', repo: REPO } }]).sent).toEqual([
      { activity: 'Testing', use_case: 'running tests', source: 'detection' },
      { activity: 'Development', source: 'detection' },
    ])
  })

  it('leaving a detected work item sends one stretch without it, then nothing', () => {
    const { sent } = run([edit('feat/1566-x'), edit('main'), { kind: 'edit', git: { branch: 'main', repo: REPO } }])
    expect(sent).toEqual([
      { activity: 'Development', use_case: 'new feature', work_item: 'widgets#1566', source: 'detection' },
      { activity: 'Development', source: 'detection' },
    ])
  })

  it('a clearing stretch whose post failed is sent again on the next event', () => {
    const first = step(emptyState(), edit('feat/1566-x'))
    const cleared = step(first.state, edit('main'))
    expect(cleared.stretch).toEqual({ activity: 'Development', source: 'detection' })
    const unsent = { ...cleared.state, key: first.state.key }
    expect(step(unsent, edit('main')).stretch).toEqual({ activity: 'Development', source: 'detection' })
  })

  it('a Rework stretch whose post failed is sent again, still as Rework', () => {
    const reviewed = step(emptyState(), cmd('gh pr review 3', 'feat/1566-x'))
    const rework = step(reviewed.state, cmd('git commit -m x', 'feat/1566-x', { commit: commit('fix: a') }))
    expect(rework.stretch).toMatchObject({ activity: 'Rework', use_case: 'fixing review findings' })
    const unsent = { ...rework.state, key: reviewed.state.key }
    expect(step(unsent, { kind: 'edit', git: { branch: 'feat/1566-x', repo: REPO } }).stretch).toMatchObject({
      activity: 'Rework',
      use_case: 'fixing review findings',
      work_item: 'widgets#1566',
    })
  })

  it('a test run off any work item is still Testing, without a work item', () => {
    expect(run([cmd('npm test', 'main')]).sent).toEqual([{ activity: 'Testing', use_case: 'running tests', source: 'detection' }])
  })

  it('the open PR head branch gives the work item when the branch does not', () => {
    const { sent } = run([edit('my-working-branch', { prHead: 'feat/1566-x' })])
    expect(sent[0].work_item).toBe('widgets#1566')
  })

  it('moving to another work item is a new stretch, with its own review history', () => {
    const { sent } = run([
      cmd('gh pr review 3', 'feat/1566-x'),
      cmd('git commit -m x', 'feat/1567-y', { commit: commit('feat: y', ['a.ts'], 'c2') }),
    ])
    expect(sent[1]).toMatchObject({ activity: 'Development', work_item: 'widgets#1567' })
  })

  it('never guesses: a command that matches no rule opens nothing, and ends a carried Testing or Release stretch', () => {
    expect(run([cmd('node scripts/x.mjs', 'main')]).sent).toEqual([])
    expect(run([cmd('npm test', 'main'), cmd('node scripts/x.mjs', 'main'), cmd('python3 y.py', 'main')]).sent).toEqual([
      { activity: 'Testing', use_case: 'running tests', source: 'detection' },
      { activity: null, source: 'detection' },
    ])
    expect(run([cmd('gh workflow run deploy.yml', 'main'), cmd('node x.mjs', 'main')]).sent.map((s) => s.activity)).toEqual(['Release', null])
  })

  it('Development comes only from source work: an edit in the checkout, a commit or a build', () => {
    expect(run([{ kind: 'edit', path: '/home/me/notes/today.md', git: { branch: 'main', repo: REPO } }]).sent).toEqual([])
    expect(run([edit('main')]).sent).toEqual([{ activity: 'Development', source: 'detection' }])
    expect(run([cmd('npm run build', 'feat/1566-x')]).sent).toEqual([
      { activity: 'Development', use_case: 'new feature', work_item: 'widgets#1566', source: 'detection' },
    ])
  })

  it.each([
    ['gh pr comment 12 --body-file b.md', 'Coordination', undefined],
    ['gh pr ready 12', 'Coordination', undefined],
    ['gh pr merge 12 --squash', 'Coordination', undefined],
    ['gh issue comment 7 --body x', 'Coordination', undefined],
    ['gh api graphql -f query=mutation{resolveReviewThread(input:{threadId:"x"}){thread{id}}}', 'Coordination', undefined],
    ['gh api repos/o/r/pulls/3/comments/99/replies -f body=done', 'Coordination', undefined],
    ['gh run view 123 --log-failed', 'Support and operations', 'incident diagnosis'],
    ['kubectl logs deploy/api', 'Support and operations', 'incident diagnosis'],
    ['curl -fsS https://app.example.test/api/health', 'Support and operations', 'alert or health check'],
  ])('%s is %s', (command, activity, useCase) => {
    expect(run([cmd(command, 'main')]).sent).toEqual([{ activity, ...(useCase ? { use_case: useCase } : {}), source: 'detection' }])
  })

  it('a commit that did not move HEAD is not a new commit, so it is no source work and ends the Testing stretch', () => {
    const { sent } = run([
      cmd('gh pr review 3', 'feat/1566-x'),
      cmd('git commit -m x', 'feat/1566-x', { commit: commit('fix: a', ['a.ts'], 'c1') }),
      cmd('npm test', 'feat/1566-x'),
      cmd('git commit -m x', 'feat/1566-x', { commit: commit('fix: a', ['a.ts'], 'c1') }),
    ])
    expect(sent.map((s) => s.activity)).toEqual(['Review', 'Rework', 'Testing', null])
  })

  it('a quoted health address or review-thread mutation still matches its rule', () => {
    expect(run([cmd('curl -fsS "https://app.example.test/api/health"', 'main')]).sent.map((s) => s.activity)).toEqual(['Support and operations'])
    expect(
      run([cmd(`gh api graphql -f query='mutation{addPullRequestReviewThreadReply(input:{body:"ok"}){comment{id}}}'`, 'main')]).sent.map((s) => s.activity),
    ).toEqual(['Coordination'])
    expect(run([cmd('echo "a && npm test"', 'main')]).sent).toEqual([])
  })

  it('a commit that failed is never a new commit, even with no HEAD seen before', () => {
    expect(run([{ ...cmd('git commit -m x', 'main', { commit: commit('feat: a', ['a.ts'], 'c9') }), failed: true }]).sent).toEqual([])
  })

  it.each(['../notes.md', '..\\notes.md', 'C:\\Users\\me\\notes.md', 'C:/Users/me/notes.md', '\\\\share\\notes.md', '~/notes.md', '/home/me/notes.md'])(
    'an edit at %s is outside the checkout, so it is no source work',
    (path) => {
      expect(run([{ kind: 'edit', path, git: { branch: 'main', repo: REPO } }]).sent).toEqual([])
    },
  )
})

describe('labels are the standard ones', () => {
  it('every activity and use case the rules can emit is seeded by migration 0241', () => {
    const sql = readFileSync(join(process.cwd(), 'drizzle/migrations/0241_work_stretches.sql'), 'utf8')
    for (const activity of Object.values(ACTIVITY) as string[]) {
      expect(sql.toLowerCase(), activity).toContain(`'${activity.toLowerCase()}'`)
    }
    for (const useCase of Object.keys(USE_CASE_ACTIVITY)) expect(sql, useCase).toContain(`'${useCase}'`)
    const used = [
      ...WORK_RULES.commands.map((r: { useCase?: string }) => r.useCase),
      ...WORK_RULES.commit.prefixes.map((r: { useCase: string }) => r.useCase),
      ...WORK_RULES.branchPrefixes.map((r: { useCase: string }) => r.useCase),
      ...WORK_RULES.files.map((r: { useCase: string }) => r.useCase),
      ...WORK_RULES.labels.map((r: { useCase: string }) => r.useCase),
      'fixing review findings',
      'fixing CI',
    ].filter(Boolean) as string[]
    for (const u of used) expect(USE_CASE_ACTIVITY, u).toHaveProperty([u])
  })
})

describe('metadata only', () => {
  it('the normalised input has no field for content', () => {
    const n = normalizeEvent({
      kind: 'command',
      command: 'npm test',
      prompt: 'secret prompt',
      content: 'file body',
      tool_response: { stdout: 'x' },
      diff: '+code',
      git: { branch: 'b', repo: 'R', content: 'x', diff: 'y', commit: { sha: 's', subject: 'subj', files: ['a'], patch: 'p', body: 'b' } },
    })
    expect(Object.keys(n!).sort()).toEqual(['branch', 'command', 'commit', 'failed', 'kind', 'labels', 'path', 'prHead', 'repo', 'tool'])
    expect(Object.keys(n!.commit!).sort()).toEqual(['files', 'sha', 'subject'])
    expect(JSON.stringify(n)).not.toMatch(/secret prompt|file body|\+code/)
  })

  it('sent stretches carry only labels', () => {
    const { sent } = run([{ ...cmd('npm test', 'feat/1566-x'), prompt: 'secret', content: 'body' }])
    expect(Object.keys(sent[0]).sort()).toEqual(['activity', 'source', 'use_case', 'work_item'])
  })

  it('bounds what it keeps', () => {
    const long = 'x'.repeat(5000)
    const n = normalizeEvent({ kind: 'command', command: long, git: { branch: long, commit: { sha: 's', subject: long, files: Array(1000).fill('f') } } })
    expect(n!.command!.length).toBeLessThanOrEqual(WORK_RULES.limits.commandChars)
    expect(n!.branch!.length).toBeLessThanOrEqual(WORK_RULES.limits.branchChars)
    expect(n!.commit!.files.length).toBeLessThanOrEqual(WORK_RULES.limits.filesPerCommit + 1)
  })

  it('every default pattern stays linear on repeated ambiguous flags', () => {
    const hostile = ['git\t' + '-C\t-!\t'.repeat(24) + '#', 'git ' + '-c a '.repeat(40) + '#', 'gh api ' + '/pulls/1/comments/'.repeat(30) + '#']
    const patterns = [...WORK_RULES.readOnlyCommands, ...WORK_RULES.commands.map((r: { pattern: string }) => r.pattern)]
    for (const p of patterns) {
      const re = new RegExp(p)
      for (const s of hostile) {
        const t = performance.now()
        re.test(s)
        expect(performance.now() - t, p).toBeLessThan(50)
      }
    }
  })

  it('keeps the per-session state small however many work items pass', () => {
    let state: unknown = emptyState()
    for (let i = 1; i <= 200; i++) {
      state = step(state, cmd('gh pr review 3', `feat/${i}-x`)).state
    }
    const s = state as ReturnType<typeof emptyState>
    expect(Object.keys(s.reviewed).length).toBeLessThanOrEqual(WORK_RULES.limits.itemsKept)
    expect(JSON.stringify(s).length).toBeLessThan(4000)
  })
})

describe('what the server says', () => {
  it('stops for the session after overruled', () => {
    const s = applyReply(step(emptyState(), cmd('npm test', 'feat/1566-x')).state, { applied: false, reason: 'overruled', current_source: 'person' })
    expect(s.stop).toBe('overruled')
    expect(step(s, cmd('gh pr review 1', 'feat/1566-x')).stretch).toBeNull()
    expect(releaseOffStop(s).stop).toBe('overruled')
  })

  it.each(['source-off', 'opted-out'])('%s stops until the next session start', (reason) => {
    const s = applyReply(emptyState(), { applied: false, reason })
    expect(s.stop).toBe('off')
    expect(step(s, cmd('npm test', 'feat/1566-x')).stretch).toBeNull()
    expect(releaseOffStop(s).stop).toBeNull()
  })

  it.each(['source-off', 'opted-out'])('after %s the refused work is sent once detection is back', (reason) => {
    const proposed = step(emptyState(), edit('feat/1566-x'))
    const refused = applyReply(proposed.state, { applied: false, reason })
    expect(step(releaseOffStop(refused), edit('feat/1566-x')).stretch).toMatchObject({ work_item: 'widgets#1566' })
  })

  it.each(['source-off', 'opted-out'])('after %s the last stored item is still cleared when work leaves it', (reason) => {
    const stored = step(emptyState(), edit('feat/1566-x'))
    const proposed = step(stored.state, edit('feat/1567-y'))
    const refused = applyReply(proposed.state, { applied: false, reason }, stored.state.key)
    expect(refused.key).toBe(stored.state.key)
    expect(step(releaseOffStop(refused), edit('main')).stretch).toEqual({ activity: 'Development', source: 'detection' })
  })

  it('an applied answer changes nothing', () => {
    expect(applyReply(emptyState(), { applied: true }).stop).toBeNull()
  })

  it('reads a damaged state file as empty', () => {
    expect(sanitizeState({ v: 99, activity: 'x' })).toEqual(emptyState())
    expect(sanitizeState('nope')).toEqual(emptyState())
  })
})
