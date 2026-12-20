// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  CLASSIFICATION_PATTERN_MAX,
  CLASSIFICATION_WILDCARDS_MAX,
  ClassificationRuleBody,
  ClassificationRuleOrderBody,
  ClassificationSwitchBody,
  MAX_CLASSIFICATION_RULES,
  patternProblem,
} from '../../../shared/classification/rules'

const valid = {
  field: 'path',
  match_type: 'glob',
  pattern: 'migrations/**',
  activity: 'Development',
}

describe('a rule is an exact text, a prefix or a glob', () => {
  it('accepts the three kinds', () => {
    expect(patternProblem('exact', 'git push')).toBeNull()
    expect(patternProblem('prefix', 'feat/')).toBeNull()
    expect(patternProblem('glob', 'migrations/**')).toBeNull()
    expect(patternProblem('glob', 'src/*/test?.ts')).toBeNull()
    expect(patternProblem('exact', 'docs/v1.2 (draft)'.replace('(draft)', 'draft'))).toBeNull()
  })

  it.each(['(', ')', '[', ']', '{', '}', '|', '^', '$', '+', '\\'])(
    'refuses the regular-expression character %s in every kind',
    (c) => {
      for (const kind of ['exact', 'prefix', 'glob'] as const) {
        expect(patternProblem(kind, `a${c}b*`), `${kind} ${c}`).toMatch(/regular expression/)
      }
    },
  )

  it('refuses a regular expression as a whole', () => {
    expect(patternProblem('glob', '^migrations/.*\\.sql$')).not.toBeNull()
    expect(patternProblem('glob', '(a|b)*')).not.toBeNull()
  })

  it('keeps wildcards for globs, and a glob needs one', () => {
    expect(patternProblem('exact', 'src/*')).toMatch(/glob/)
    expect(patternProblem('prefix', 'src/?')).toMatch(/glob/)
    expect(patternProblem('glob', 'src/file.ts')).toMatch(/needs a wildcard/)
  })

  it('bounds the work a client does: no *** and at most eight wildcards, 200 characters', () => {
    expect(patternProblem('glob', 'a***b')).not.toBeNull()
    expect(patternProblem('glob', '*a'.repeat(CLASSIFICATION_WILDCARDS_MAX))).toBeNull()
    expect(patternProblem('glob', '*a'.repeat(CLASSIFICATION_WILDCARDS_MAX + 1))).toMatch(/at most/)
    expect(patternProblem('exact', 'x'.repeat(CLASSIFICATION_PATTERN_MAX))).toBeNull()
    expect(patternProblem('exact', 'x'.repeat(CLASSIFICATION_PATTERN_MAX + 1))).toMatch(/at most/)
  })

  it('refuses an empty pattern and control characters', () => {
    expect(patternProblem('exact', '   ')).not.toBeNull()
    expect(patternProblem('exact', 'a\nb')).not.toBeNull()
  })
})

describe('ClassificationRuleBody', () => {
  it('takes a rule with and without a use case', () => {
    expect(ClassificationRuleBody.safeParse(valid).success).toBe(true)
    expect(ClassificationRuleBody.safeParse({ ...valid, use_case: null }).success).toBe(true)
    expect(ClassificationRuleBody.safeParse({ ...valid, use_case: 'Bug fix' }).success).toBe(true)
  })

  it('refuses a regular expression with a message on the pattern', () => {
    const r = ClassificationRuleBody.safeParse({ ...valid, pattern: '(a|b)' })
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0]?.path).toEqual(['pattern'])
  })

  it('refuses unknown fields, an unknown field kind and an unknown match type', () => {
    expect(ClassificationRuleBody.safeParse({ ...valid, regex: true }).success).toBe(false)
    expect(ClassificationRuleBody.safeParse({ ...valid, field: 'prompt' }).success).toBe(false)
    expect(ClassificationRuleBody.safeParse({ ...valid, match_type: 'regex' }).success).toBe(false)
  })

  it('refuses a missing activity', () => {
    const rest: Record<string, unknown> = { ...valid }
    delete rest.activity
    expect(ClassificationRuleBody.safeParse(rest).success).toBe(false)
  })
})

describe('the other bodies', () => {
  it('an order is a list of ids and nothing else', () => {
    const id = '9a1e0000-0000-4000-8000-000000000001'
    expect(ClassificationRuleOrderBody.safeParse({ ids: [id] }).success).toBe(true)
    expect(ClassificationRuleOrderBody.safeParse({ ids: [] }).success).toBe(false)
    expect(ClassificationRuleOrderBody.safeParse({ ids: ['x'] }).success).toBe(false)
    expect(
      ClassificationRuleOrderBody.safeParse({ ids: Array(MAX_CLASSIFICATION_RULES + 1).fill(id) })
        .success,
    ).toBe(false)
  })

  it('the switch takes on-now or keep-off', () => {
    expect(ClassificationSwitchBody.safeParse({ action: 'on-now' }).success).toBe(true)
    expect(ClassificationSwitchBody.safeParse({ action: 'keep-off' }).success).toBe(true)
    expect(ClassificationSwitchBody.safeParse({ action: 'off' }).success).toBe(false)
  })
})
