#!/usr/bin/env node
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const isMain = () => process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const codexTools = [
  'codex-cutover-config.mjs',
  'codex-device-store.mjs',
  'codex-emit.mjs',
  'codex-hook-trust.mjs',
  'codex-install.mjs',
  'codex-redeem.mjs',
  'codex-thread-cutover.mjs',
  'codex-thread-delta.mjs',
  'codex-thread-source.mjs',
  'codex-thread-store.mjs',
  'codex-thread-sync.mjs',
  'codex-usage.mjs',
]

const sharedTools = [
  'argv-guard.mjs',
  'device-store.mjs',
  'endpoint-guard.mjs',
  'is-main.mjs',
  'otlp-logs.mjs',
  'real-home.mjs',
  'tokenscope-project.mjs',
]

const json = (value) => JSON.stringify(value, null, 2) + '\n'

const marketplace = (name) => ({
  name,
  plugins: [
    {
      name: 'tokenscope',
      source: { source: 'local', path: './plugins/tokenscope' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
})

export async function pluginFiles() {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const sourceSkills = join(root, 'codex-plugin', 'skills')
  const entries = await readdir(sourceSkills, { withFileTypes: true })
  const skills = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('tokenscope-codex-'))
    .map((entry) => entry.name)
    .sort()
  if (!skills.includes('tokenscope-codex-setup')) throw new Error('The Codex setup skill is missing.')

  const files = new Map()
  files.set(
    '.codex-plugin/plugin.json',
    Buffer.from(
      json({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'tokenscope',
        version,
        description: 'Attribute local AI usage to projects with TokenScope.',
        skills: './skills/',
      }),
    ),
  )
  for (const name of skills) {
    files.set(`skills/${name}/SKILL.md`, await readFile(join(sourceSkills, name, 'SKILL.md')))
  }
  const modules = [
    { directory: 'codex-plugin/scripts', names: codexTools },
    { directory: 'plugin/scripts', names: sharedTools },
  ]
  for (const { directory, names } of modules) {
    for (const name of names) {
      files.set(`codex-tools/${directory}/${name}`, await readFile(join(root, directory, name)))
    }
  }
  return files
}

async function writeFiles(base, files) {
  for (const [path, contents] of files) {
    await mkdir(dirname(join(base, path)), { recursive: true })
    await writeFile(join(base, path), contents)
  }
}

async function listFiles(base, prefix = '') {
  const found = []
  let entries
  try {
    entries = await readdir(join(base, prefix), { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return found
    throw error
  }
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...(await listFiles(base, path)))
    else found.push(path)
  }
  return found.sort()
}

const committedMarketplace = '.agents/plugins/marketplace.json'
const committedPlugin = 'plugins/tokenscope'

export async function committedFiles() {
  const files = new Map()
  files.set(committedMarketplace, Buffer.from(json(marketplace('tokenscope'))))
  for (const [path, contents] of await pluginFiles()) files.set(`${committedPlugin}/${path}`, contents)
  return files
}

export async function committedDrift(repo = root) {
  const expected = await committedFiles()
  const actual = new Set(await listFiles(repo, committedPlugin))
  const drift = []
  for (const [path, contents] of expected) {
    actual.delete(path)
    let current = null
    try {
      current = await readFile(join(repo, path))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (!current || !current.equals(contents)) drift.push(path)
  }
  return [...drift, ...actual]
}

async function syncCommitted() {
  await rm(join(root, committedPlugin), { recursive: true, force: true })
  await writeFiles(root, await committedFiles())
}

async function packageCodex(output) {
  await mkdir(output)
  await writeFiles(join(output, 'plugins', 'tokenscope'), await pluginFiles())
  await writeFiles(output, new Map([['.agents/plugins/marketplace.json', Buffer.from(json(marketplace('tokenscope-local')))]]))
  await writeFile(
    join(output, 'README.md'),
    '# TokenScope for Codex\n\n' +
      'Offline copy of the plugin. Add this directory as a local marketplace and install `tokenscope@tokenscope-local`. ' +
      'The helpers are inside the plugin, under `plugins/tokenscope/codex-tools`. ' +
      'Register your deployment with `codex mcp add tokenscope --url <origin>/api/v1/mcp`, open a new Codex session ' +
      'and run `$tokenscope-codex-setup <origin>`. See `docs/wiki/Codex-Client.md` for the supported setup.\n',
  )
}

if (isMain()) {
  try {
    const { values } = parseArgs({
      options: { out: { type: 'string' }, sync: { type: 'boolean' }, check: { type: 'boolean' } },
    })
    if (values.sync) {
      await syncCommitted()
      process.stdout.write('Updated the committed Codex plugin.\n')
    } else if (values.check) {
      const drift = await committedDrift()
      if (drift.length) throw new Error(`The committed Codex plugin is stale (${drift.join(', ')}). Run: node scripts/package-codex.mjs --sync`)
      process.stdout.write('The committed Codex plugin is up to date.\n')
    } else {
      if (!values.out) throw new Error('Use --out <new-directory>, --sync or --check.')
      await packageCodex(resolve(values.out))
      process.stdout.write('Created the TokenScope Codex package. See README.md in the output directory.\n')
    }
  } catch (error) {
    process.stderr.write(
      error.code === 'EEXIST'
        ? 'Choose a new output directory.\n'
        : `Could not package Codex. ${error.message}\n`,
    )
    process.exitCode = 1
  }
}
