import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const ROOT = resolve(__dirname, '../../..')
const MAIN = readFileSync(resolve(ROOT, 'infra/main.bicep'), 'utf8')
const MODULE = readFileSync(resolve(ROOT, 'infra/modules/read-identity.bicep'), 'utf8')
const DEV_PARAMS = PUBLIC_SNAPSHOT ? null : readFileSync(resolve(ROOT, 'infra/parameters/dev.bicepparam'), 'utf8')

const READER = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'
const LOG_ANALYTICS_READER = '73c42c96-874c-492b-b04d-ab87d138a893'

describe('optional read identity', () => {
  it('is off unless an installer names a subject, and needs deployRbac', () => {
    expect(MAIN).toMatch(/^param readIdentityGithubSubject string = ''$/m)
    expect(MAIN).toMatch(/^module readIdentity 'modules\/read-identity\.bicep' = if \(deployRbac && !empty\(readIdentityGithubSubject\)\) \{$/m)
  })

  it('gets exactly one role, Log Analytics Reader, never Reader (which also reads the workspace shared keys)', () => {
    const grants = [...MODULE.matchAll(/'Microsoft\.Authorization\/roleAssignments@/g)]
    expect(grants).toHaveLength(1)
    expect(MODULE).toContain(`var logAnalyticsReaderRoleId = '${LOG_ANALYTICS_READER}'`)
    expect(MODULE).not.toContain(READER)
    expect(MODULE).toContain("principalType: 'ServicePrincipal'")
  })

  it('signs in only through one GitHub federated credential with the given subject', () => {
    const creds = [...MODULE.matchAll(/'federatedIdentityCredentials'/g)]
    expect(creds).toHaveLength(1)
    expect(MODULE).toContain("issuer: 'https://token.actions.githubusercontent.com'")
    expect(MODULE).toContain('subject: githubSubject')
  })

  it.skipIf(PUBLIC_SNAPSHOT)('dev binds it to this repo\'s read environment only', () => {
    expect(DEV_PARAMS).toMatch(/^param readIdentityGithubSubject = 'repo:acme-appdev\/TokenScope:environment:read'$/m)
  })
})
