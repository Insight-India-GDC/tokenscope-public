import { describe, it, expect } from 'vitest'
import { computeGrantedScopes, OAUTH_SCOPES } from '../../../server/auth/oauth'
import { oauthScopeLabel } from '../../../shared/oauth-scopes'

describe('computeGrantedScopes', () => {
  it('grants read alone when no scope is asked for', () => {
    expect(computeGrantedScopes(undefined, 'admin')).toEqual(['tokenscope.read'])
    expect(computeGrantedScopes('', 'platform-admin')).toEqual(['tokenscope.read'])
  })

  it('grants tokenscope.admin to an admin or platform admin who asked for it', () => {
    for (const role of ['admin', 'platform-admin']) {
      expect(computeGrantedScopes('tokenscope.read tokenscope.admin', role)).toEqual(['tokenscope.read', 'tokenscope.admin'])
    }
  })

  it('drops tokenscope.admin for every other role without an error', () => {
    for (const role of ['developer', 'manager', 'finance', 'global-finops', '', undefined, null]) {
      expect(computeGrantedScopes('tokenscope.read tokenscope.admin', role)).toEqual(['tokenscope.read'])
    }
  })

  it('never grants admin on its own to a non-admin, and never unasked', () => {
    expect(computeGrantedScopes('tokenscope.admin', 'developer')).toEqual([])
    expect(computeGrantedScopes('tokenscope.read', 'admin')).toEqual(['tokenscope.read'])
  })

  it('still refuses emit and unknown scopes, even for an admin', () => {
    expect(computeGrantedScopes('tokenscope.read tokenscope.emit tokenscope.root *', 'platform-admin')).toEqual(['tokenscope.read'])
  })

  it('lists a repeated scope once', () => {
    expect(computeGrantedScopes('tokenscope.admin tokenscope.admin tokenscope.read', 'admin')).toEqual(['tokenscope.admin', 'tokenscope.read'])
  })

  it('advertises the admin scope and labels it in plain words', () => {
    expect(OAUTH_SCOPES).toContain('tokenscope.admin')
    expect(oauthScopeLabel('tokenscope.admin')).toBe('Act as an admin: create projects')
  })
})
