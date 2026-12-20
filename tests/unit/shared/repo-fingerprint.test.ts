// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { githubRepoFingerprint, parseRepoRef } from '../../../shared/projects/repo-fingerprint'

const WEB = createHash('sha256').update('github.com/acme/web-app').digest('hex')

describe('parseRepoRef', () => {
  it('gives one fingerprint for every way of writing the same GitHub repository', () => {
    const forms = [
      'acme/web-app',
      'Acme/Web-App',
      'https://github.com/acme/web-app',
      'https://github.com/acme/web-app.git',
      'https://github.com/acme/web-app/',
      'https://someone:token@github.com/acme/web-app.git',
      'https://github.com:443/acme/web-app.git',
      'git@github.com:acme/web-app.git',
      'ssh://git@github.com:22/acme/web-app.git',
      'github.com/acme/web-app',
      '  GIT@GITHUB.COM:ACME/WEB-APP  ',
    ]
    for (const f of forms) expect(parseRepoRef(f)?.fingerprint, f).toBe(WEB)
  })

  it('returns the host and the readable owner and name, keeping the case it was given', () => {
    expect(parseRepoRef('git@github.com:Acme/Web-App.git')).toEqual({ fingerprint: WEB, host: 'github.com', owner: 'Acme', name: 'Web-App' })
  })

  it('tells hosts and repositories apart', () => {
    const gh = parseRepoRef('acme/web-app')!.fingerprint
    expect(parseRepoRef('https://gitlab.example.com/acme/web-app')!.fingerprint).not.toBe(gh)
    expect(parseRepoRef('acme/web-app2')!.fingerprint).not.toBe(gh)
    expect(parseRepoRef('https://gitlab.example.com/acme/web-app')).toMatchObject({ host: 'gitlab.example.com', owner: 'acme', name: 'web-app' })
  })

  it('keeps nested groups on hosts that have them', () => {
    expect(parseRepoRef('git@gitlab.example.com:grp/sub/web.git')).toMatchObject({ host: 'gitlab.example.com', owner: 'grp/sub', name: 'web' })
  })

  it('refuses what is not a repository', () => {
    for (const bad of ['', '   ', 'web-app', 'acme/', '/web-app', 'a b/c', 'acme/web app', 'https://github.com/acme', 'https://github.com/acme/web-app/tree/main', '../etc/passwd', 'acme/..', null, undefined]) {
      expect(parseRepoRef(bad as string | null | undefined), String(bad)).toBeNull()
    }
  })
})

describe('githubRepoFingerprint', () => {
  it('hashes a billing row key the same as a bound repository', () => {
    expect(githubRepoFingerprint('acme/web-app')).toBe(WEB)
  })
  it('gives nothing for a key with no owner', () => {
    expect(githubRepoFingerprint('web-app')).toBeNull()
  })
})

describe('migration 0246 backfill', () => {
  const sql = readFileSync(join(process.cwd(), 'drizzle/migrations/0246_repo_binding.sql'), 'utf8')
  it('normalises a legacy name the way parseRepoRef does before hashing it', () => {
    expect(sql).toContain("regexp_replace(regexp_replace(btrim(repo_full_name), '/+$', ''), '\\.git$', '', 'i')")
    expect(sql).toContain("'github.com/' ||")
    for (const legacy of ['acme/web-app.git', 'acme/web-app/', ' Acme/Web-App ', 'acme/web-app.GIT/']) {
      expect(githubRepoFingerprint(legacy)).toBe(WEB)
    }
  })
  it('closes each live duplicate at its immediate successor, not at any later row', () => {
    expect(sql).toContain('lead(effective_from) OVER (PARTITION BY repo_fingerprint ORDER BY effective_from, id)')
  })
})
