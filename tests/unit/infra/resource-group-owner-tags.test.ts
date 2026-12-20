import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const ROOT = resolve(__dirname, '../../..')
const MAIN = readFileSync(resolve(ROOT, 'infra/main.bicep'), 'utf8')
const DEV_PARAMS = PUBLIC_SNAPSHOT ? null : readFileSync(resolve(ROOT, 'infra/parameters/dev.bicepparam'), 'utf8')

function tagsResource(): string {
  const start = MAIN.indexOf("resource resourceGroupOwnerTags 'Microsoft.Resources/tags@")
  expect(start).toBeGreaterThan(-1)
  return MAIN.slice(start, MAIN.indexOf('\n}\n', start) + 2)
}

describe('resource group owner tags', () => {
  it('are off unless an installer names an owner', () => {
    expect(MAIN).toMatch(/^param resourceGroupOwner string = ''$/m)
    expect(MAIN).toMatch(/^param resourceGroupOwnerSecondary string = ''$/m)
    expect(tagsResource()).toMatch(/= if \(!empty\(resourceGroupOwner\) \|\| !empty\(resourceGroupOwnerSecondary\)\) \{/)
  })

  it('fail the deployment when only one of the two owners is set', () => {
    expect(tagsResource()).toMatch(
      /tags: empty\(resourceGroupOwner\) \|\| empty\(resourceGroupOwnerSecondary\)\s+\? fail\('Set both resourceGroupOwner and resourceGroupOwnerSecondary, or neither\.'\)/,
    )
  })

  it('tag the group itself, as owner and owner-secondary', () => {
    const res = tagsResource()
    expect(res).toContain("name: 'default'")
    expect(res).not.toMatch(/^\s*scope:/m)
    expect(res).toContain("{ owner: resourceGroupOwner, 'owner-secondary': resourceGroupOwnerSecondary }")
  })

  it('keep the group\'s other tags (a default tags resource replaces the whole set)', () => {
    expect(tagsResource()).toContain(': union(groupTagsWithoutOwners, {')
    expect(MAIN).toMatch(/^var groupTagsWithoutOwners = toObject\(\n\s+filter\(items\(resourceGroup\(\)\.\?tags \?\? \{\}\),/m)
  })

  it('drop an existing owner tag in any casing, since Azure tag names ignore case', () => {
    expect(MAIN).toMatch(/^var ownerTagNames = \['owner', 'owner-secondary'\]$/m)
    expect(MAIN).toContain('t => !contains(ownerTagNames, toLower(t.key))')
  })

  it.skipIf(PUBLIC_SNAPSHOT)('dev names two owners', () => {
    expect(DEV_PARAMS).toMatch(/^param resourceGroupOwner = '[^']+@insight\.com'$/m)
    expect(DEV_PARAMS).toMatch(/^param resourceGroupOwnerSecondary = '[^']+@insight\.com'$/m)
  })
})
