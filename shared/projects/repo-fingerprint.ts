import { createHash } from 'node:crypto'

// why(invariant): one repo identity for the whole product: a binding, a billing row and (later) a plugin's classification all hash `host/owner/name` the same way, so they meet on the fingerprint and never on a name.
export const DEFAULT_REPO_HOST = 'github.com'

export interface RepoRef {
  fingerprint: string
  host: string
  owner: string
  name: string
}

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/

function clean(path: string): string[] | null {
  const parts = path.replace(/[?#].*$/, '').split('/').filter((s) => s !== '')
  if (parts.length < 2) return null
  const last = parts[parts.length - 1]!.replace(/\.git$/i, '')
  const all = [...parts.slice(0, -1), last]
  return all.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..') ? all : null
}

function split(input: string): { host: string; path: string } | null {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]*@)?([^/:\s]+)(?::\d*)?\/(.+)$/i.exec(input)
  if (url) return { host: url[1]!, path: url[2]! }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(input)
  if (scp) return { host: scp[1]!, path: scp[2]! }
  const parts = input.split('/')
  if (parts.length >= 3 && parts[0]!.includes('.')) return { host: parts[0]!, path: parts.slice(1).join('/') }
  return { host: DEFAULT_REPO_HOST, path: input }
}

export function repoFingerprint(host: string, owner: string, name: string): string {
  const key = `${host}/${owner}/${name}`.toLowerCase()
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

// why(invariant): a remote URL (https, ssh, scp-like, with a user, a port or `.git`) or `owner/name` (host github.com) becomes one RepoRef, or null when it is not a repo; no network, no git.
export function parseRepoRef(input: string | null | undefined): RepoRef | null {
  const text = (input ?? '').trim()
  if (!text || text.length > 400) return null
  const s = split(text)
  if (!s || !HOST.test(s.host)) return null
  const host = s.host.toLowerCase()
  const segments = clean(s.path)
  if (!segments) return null
  // why(invariant): GitHub repositories are exactly owner/name, so a link into a branch or file is refused rather than hashed as a different repo.
  if (host === DEFAULT_REPO_HOST && segments.length !== 2) return null
  const name = segments[segments.length - 1]!
  const owner = segments.slice(0, -1).join('/')
  return { fingerprint: repoFingerprint(host, owner, name), host, owner, name }
}

// why(invariant): billing rows name a repository as `owner/name` on github.com; this is the key they hash on, null when the row gave no owner.
export function githubRepoFingerprint(repoKey: string): string | null {
  const ref = parseRepoRef(repoKey)
  return ref && ref.host === DEFAULT_REPO_HOST ? ref.fingerprint : null
}
