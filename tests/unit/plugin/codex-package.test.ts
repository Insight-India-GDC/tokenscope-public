// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const script = join(root, 'scripts/package-codex.mjs')

it('builds Codex as a standalone package without publishing its entry points with Claude or Copilot', () => {
  const temp = mkdtempSync(join(tmpdir(), 'tokenscope-codex-package-'))
  try {
    const output = join(temp, 'package')
    execFileSync(process.execPath, [script, '--out', output])

    const plugin = join(output, 'plugins', 'tokenscope')
    const helpers = join(plugin, 'codex-tools', 'codex-plugin', 'scripts')
    const shipped = readdirSync(helpers).sort()
    const codexModules = readdirSync(join(root, 'codex-plugin', 'scripts')).filter((file) => file.endsWith('.mjs')).sort()
    expect(shipped).toEqual(codexModules)
    for (const retired of ['codex-receiver.mjs', 'codex-replay.mjs']) expect(shipped).not.toContain(retired)
    for (const dir of ['plugin', 'copilot-plugin']) {
      expect(readdirSync(join(root, dir, 'scripts')).filter((file) => file.startsWith('codex-'))).toEqual([])
    }

    // why(provider): Codex reads a plugin's manifest only from .codex-plugin/plugin.json; one at the plugin root is ignored.
    expect(createRequire(import.meta.url)(join(plugin, '.codex-plugin', 'plugin.json'))).toMatchObject({
      name: 'tokenscope', skills: expect.any(String),
    })
    expect(existsSync(join(plugin, 'plugin.json'))).toBe(false)

    const imports = shipped.map((file) => `import(${JSON.stringify(pathToFileURL(join(helpers, file)).href)})`).join(',')
    execFileSync(process.execPath, ['--input-type=module', '-e', `await Promise.all([${imports}])`], { cwd: temp })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

it('commits a marketplace and plugin folder that match what the package script produces', () => {
  execFileSync(process.execPath, [script, '--check'])

  const marketplace = JSON.parse(readFileSync(join(root, '.agents/plugins/marketplace.json'), 'utf8'))
  expect(marketplace).toMatchObject({
    name: 'tokenscope',
    plugins: [{ name: 'tokenscope', source: { source: 'local', path: './plugins/tokenscope' } }],
  })
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(root, 'plugins/tokenscope/.codex-plugin/plugin.json'), 'utf8'))
  expect(manifest.version).toBe(version)
})

it('finds the committed plugin files it compares (the scan is live)', async () => {
  const { committedFiles } = await import('../../../scripts/package-codex.mjs')
  const paths = [...(await committedFiles()).keys()]
  expect(paths.length).toBeGreaterThan(20)
  expect(paths).toContain('plugins/tokenscope/codex-tools/codex-plugin/scripts/codex-install.mjs')
})

it('reports every file as drift in an empty repository (negative control)', async () => {
  const { committedDrift, committedFiles } = await import('../../../scripts/package-codex.mjs')
  const empty = mkdtempSync(join(tmpdir(), 'tokenscope-codex-empty-'))
  try {
    expect(await committedDrift(empty)).toHaveLength((await committedFiles()).size)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})
