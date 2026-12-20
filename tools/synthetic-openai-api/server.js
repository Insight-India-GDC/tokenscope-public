import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { daySeconds, members, usageRows, workspaces } from './seed.js'

const usageRoute = /^\/v1\/analytics\/workspaces\/([^/]+)\/usage$/
const membersRoute = /^\/v1\/manage\/workspaces\/([^/]+)\/users$/
const usageParams = ['start_time', 'end_time', 'group', 'limit', 'page']
const memberParams = ['after', 'limit', 'email']
const monthSeconds = 30 * daySeconds

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function problem(res, status, code, message, headers) {
  send(res, status, { error: { code, message } }, headers)
}

function validParams(params, allowed) {
  return [...params.keys()].every(
    (name) => allowed.includes(name) && params.getAll(name).length === 1,
  )
}

function integer(value) {
  if (!/^-?\d+$/.test(value ?? '')) return NaN
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : NaN
}

function utcDay(seconds) {
  return Math.floor(seconds / daySeconds) * daySeconds
}

function limit(params, fallback, max) {
  const requested = params.has('limit') ? integer(params.get('limit')) : fallback
  return requested >= 1 && requested <= max ? requested : NaN
}

function usagePage(res, workspace, params, settings) {
  if (!validParams(params, usageParams)) {
    return problem(res, 400, 'invalid_query', 'Use the supported Daily Usage query parameters.')
  }
  const start = params.has('start_time') ? utcDay(integer(params.get('start_time'))) : null
  const end = params.has('end_time') ? utcDay(integer(params.get('end_time'))) : null
  const through = end ?? (start === null ? settings.today : start + monthSeconds)
  const from = start ?? through - monthSeconds
  const group = params.get('group')
  const size = limit(params, 1_000, 30_000)
  if (
    ![through, from, size].every(Number.isSafeInteger) ||
    through < from ||
    (group !== null && group !== 'workspace')
  ) {
    return problem(res, 400, 'invalid_query', 'Invalid UTC dates, group or page limit.')
  }

  const rows = usageRows(
    workspaces[workspace],
    settings.firstDay,
    group,
    settings.corrected,
  ).filter((row) => row.start_time >= from && row.start_time < through)
  const paramsWithoutPage = new URLSearchParams(params)
  paramsWithoutPage.delete('page')
  paramsWithoutPage.sort()
  const signature = createHash('sha256')
    .update(
      JSON.stringify([
        workspace,
        paramsWithoutPage.toString(),
        settings.firstDay,
        settings.corrected,
      ]),
    )
    .digest('base64url')
  const cursorFor = (offset) => Buffer.from(`${offset}:${signature}`).toString('base64url')
  const page = params.get('page')
  let offset = 0
  if (page !== null) {
    offset = integer(Buffer.from(page, 'base64url').toString().split(':', 1)[0])
    if (!(
      offset > 0 &&
      offset < rows.length &&
      offset % size === 0 &&
      page === cursorFor(offset)
    )) {
      return problem(res, 400, 'invalid_cursor', 'Pass next_page with the same query parameters.')
    }
    if (settings.failNextPage) {
      return problem(
        res,
        500,
        'internal_error',
        'Synthetic upstream failure on a continuation page.',
      )
    }
  }

  const data = rows.slice(offset, offset + size)
  const hasMore = offset + size < rows.length
  return send(res, 200, {
    object: 'page',
    data,
    has_more: hasMore,
    next_page: hasMore ? cursorFor(offset + size) : null,
  })
}

function memberPage(res, workspace, params) {
  const size = limit(params, 20, 1_000)
  if (!validParams(params, memberParams) || !Number.isInteger(size)) {
    return problem(res, 400, 'invalid_query', 'Use a valid member page limit and query parameters.')
  }

  const after = params.get('after')
  const email = params.get('email')?.trim().toLowerCase()
  let roster = members(workspaces[workspace])
  if (email !== undefined) {
    if (after !== null)
      return problem(res, 400, 'invalid_cursor', 'Email cannot be combined with after.')
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      return problem(res, 400, 'invalid_email', 'Provide a valid email address.')
    }
    roster = roster.filter((member) => member.email === email)
  } else if (after !== null) {
    if (after === '') return problem(res, 400, 'invalid_cursor', 'Provide a valid member cursor.')
    const index = roster.findIndex((member) => member.id === after)
    if (index === -1) return problem(res, 404, 'not_found', 'Cursor member was not found.')
    roster = roster.slice(index + 1)
  }

  const data = roster.slice(0, size)
  return send(res, 200, {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: roster.length > size,
  })
}

export function createOpenAiShim(env = process.env) {
  const today = utcDay(Date.now() / 1_000)
  const firstDay = env.OPENAI_SHIM_FIRST_DAY
  const timestamp = firstDay
    ? Date.parse(firstDay + 'T00:00:00Z')
    : (today - 2 * daySeconds) * 1_000
  if (
    !Number.isFinite(timestamp) ||
    (firstDay && new Date(timestamp).toISOString().slice(0, 10) !== firstDay)
  ) {
    throw new Error('OPENAI_SHIM_FIRST_DAY must be a UTC date in YYYY-MM-DD format.')
  }
  const settings = {
    today,
    firstDay: timestamp / 1_000,
    corrected: env.OPENAI_SHIM_REVISION === 'corrected',
    failNextPage: env.OPENAI_SHIM_USAGE_FAILURE === 'continuation',
  }
  const rateLimited = new Set()
  const credentials = new Map(
    [
      [env.OPENAI_SHIM_ADMIN_KEY, ['usage', 'members']],
      [env.OPENAI_SHIM_MEMBER_KEY, ['members']],
      [env.OPENAI_SHIM_USAGE_KEY, ['usage']],
    ].filter(([key]) => key),
  )

  return createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && pathname === '/') {
      return send(res, 200, { service: 'synthetic-openai-api', status: 'ok' })
    }

    const usage = usageRoute.exec(pathname)
    const match = usage ?? membersRoute.exec(pathname)
    if (req.method !== 'GET' || !match) {
      return problem(res, 404, 'not_found', 'This route is outside the synthetic API contract.')
    }
    const key = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const scopes = credentials.get(key)
    if (!scopes)
      return problem(res, 401, 'invalid_api_key', 'A valid synthetic Admin key is required.')

    const workspace = match[1]
    const scope = usage ? 'usage' : 'members'
    if (!Object.hasOwn(workspaces, workspace) || !scopes.includes(scope)) {
      return problem(
        res,
        403,
        'access_denied',
        'The Admin key cannot read this workspace or resource.',
      )
    }
    if (
      usage &&
      env.OPENAI_SHIM_USAGE_FAILURE === 'rate-limit-once' &&
      !rateLimited.has(workspace)
    ) {
      rateLimited.add(workspace)
      return problem(res, 429, 'rate_limit_exceeded', 'Synthetic Daily Usage rate limit.', {
        'retry-after': '1',
      })
    }

    return usage
      ? usagePage(res, workspace, searchParams, settings)
      : memberPage(res, workspace, searchParams)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createOpenAiShim().listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '127.0.0.1')
}
