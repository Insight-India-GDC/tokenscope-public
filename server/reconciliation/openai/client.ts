import type { z } from 'zod'
import { memberPage, usagePage } from './wire'
import type { OpenAiDailyUsageRow, OpenAiWorkspaceMember } from './wire'

export type { OpenAiDailyUsageRow, OpenAiWorkspaceMember } from './wire'

const PROVIDER_ORIGIN = 'https://api.chatgpt.com'
const DAY_SECONDS = 86_400
const MAX_PAGES = 500
const TIMEOUT_MS = 15_000

export class OpenAiWorkspaceApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(`OpenAI workspace API request failed (HTTP ${status}).`)
  }
}

function providerOrigin(override: string | undefined) {
  if (!override) return PROVIDER_ORIGIN
  const url = new URL(override)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    (url.origin !== PROVIDER_ORIGIN && (!loopback || !['http:', 'https:'].includes(url.protocol)))
  )
    throw new Error(
      'OpenAI workspace API origin must be the official origin or a local loopback shim.',
    )
  return url.origin
}

async function fetchWire(url: URL, adminKey: string): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${adminKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new OpenAiWorkspaceApiError(503)
  }
  if (!response.ok) {
    await response.body?.cancel()
    const retry = response.headers.get('retry-after')
    const retryAfterSeconds = retry && /^\d{1,9}$/.test(retry) ? Number(retry) : undefined
    throw new OpenAiWorkspaceApiError(response.status, retryAfterSeconds)
  }

  return response.json().catch(() => {
    throw new OpenAiWorkspaceApiError(502)
  })
}

async function readResponse<T>(url: URL, schema: z.ZodType<T>, adminKey: string): Promise<T> {
  const parsed = schema.safeParse(await fetchWire(url, adminKey))
  if (!parsed.success) throw new OpenAiWorkspaceApiError(502)
  return parsed.data
}

async function readPages<T extends { has_more: boolean; data: TRow[] }, TRow>(
  url: URL,
  adminKey: string,
  schema: z.ZodType<T>,
  cursor: { parameter: string; next: (page: T) => string | null },
): Promise<TRow[]> {
  const rows: TRow[] = []
  const seen = new Set<string>()
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    const page = await readResponse(url, schema, adminKey)
    rows.push(...page.data)
    if (!page.has_more) return rows
    const next = cursor.next(page)
    if (!next || page.data.length === 0 || seen.has(next)) throw new OpenAiWorkspaceApiError(502)
    seen.add(next)
    url.searchParams.set(cursor.parameter, next)
  }
  throw new OpenAiWorkspaceApiError(502)
}

function verifyDailyRows(
  rows: OpenAiDailyUsageRow[],
  start: number,
  end: number,
  workspace: boolean,
) {
  const seen = new Set<string>()
  for (const row of rows) {
    const key = JSON.stringify([row.start_time, row.user_id])
    if (
      row.start_time < start ||
      row.start_time >= end ||
      row.start_time % DAY_SECONDS !== 0 ||
      row.end_time !== row.start_time + DAY_SECONDS ||
      workspace !== (row.user_id === null) ||
      (row.actor && row.actor.user_id !== row.user_id) ||
      row.clients.length !== new Set(row.clients.map((client) => client.client_id)).size ||
      seen.has(key)
    )
      throw new OpenAiWorkspaceApiError(502)
    seen.add(key)
  }
}

export function createOpenAiWorkspaceClient({
  workspaceId,
  adminKey,
  baseUrl,
  pageSize = 1_000,
}: {
  workspaceId: string
  adminKey: string
  baseUrl?: string
  pageSize?: number
}) {
  const origin = providerOrigin(baseUrl ?? process.env.NUXT_OPENAI_API_BASE)
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(workspaceId)) {
    throw new Error('OpenAI workspace ID must be a UUID.')
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1_000)
    throw new Error('OpenAI workspace read page size is outside the supported range.')

  const usageUrl = () => new URL(`/v1/analytics/workspaces/${workspaceId}/usage`, origin)
  const memberUrl = () => new URL(`/v1/manage/workspaces/${workspaceId}/users`, origin)

  function withUsageWindow(url: URL, start: Date, end: Date, group?: 'workspace') {
    const first = start.getTime() / 1_000
    const through = end.getTime() / 1_000
    if (first % DAY_SECONDS !== 0 || through % DAY_SECONDS !== 0 || first >= through) {
      throw new Error('OpenAI usage reads require a nonempty window at UTC day boundaries.')
    }
    url.searchParams.set('start_time', String(first))
    url.searchParams.set('end_time', String(through))
    if (group) url.searchParams.set('group', group)
    return { first, through }
  }

  return {
    async readUsage(
      start: Date,
      end: Date,
      options: { group?: 'workspace' } = {},
    ): Promise<OpenAiDailyUsageRow[]> {
      const url = usageUrl()
      const { first, through } = withUsageWindow(url, start, end, options.group)
      url.searchParams.set('limit', String(pageSize))
      const rows = await readPages<z.infer<typeof usagePage>, OpenAiDailyUsageRow>(
        url,
        adminKey,
        usagePage,
        {
          parameter: 'page',
          next: (page) => page.next_page,
        },
      )
      verifyDailyRows(rows, first, through, options.group === 'workspace')
      return rows
    },

    async readMembers(): Promise<OpenAiWorkspaceMember[]> {
      const url = memberUrl()
      url.searchParams.set('limit', String(pageSize))
      const rows = await readPages<z.infer<typeof memberPage>, OpenAiWorkspaceMember>(
        url,
        adminKey,
        memberPage,
        {
          parameter: 'after',
          next: (page) => page.last_id,
        },
      )
      if (rows.length !== new Set(rows.map((row) => row.id)).size)
        throw new OpenAiWorkspaceApiError(502)
      return rows
    },

    async sampleUsage(start: Date, end: Date) {
      const url = usageUrl()
      const { first, through } = withUsageWindow(url, start, end)
      url.searchParams.set('limit', '1')
      const page = await readResponse(url, usagePage, adminKey)
      verifyDailyRows(page.data, first, through, false)
      return page
    },

    async sampleMembers() {
      const url = memberUrl()
      url.searchParams.set('limit', '1')
      return readResponse(url, memberPage, adminKey)
    },

    async inspectUsageWire(start: Date, end: Date) {
      const url = usageUrl()
      withUsageWindow(url, start, end)
      url.searchParams.set('limit', '1')
      return fetchWire(url, adminKey)
    },

    async inspectMembersWire() {
      const url = memberUrl()
      url.searchParams.set('limit', '1')
      return fetchWire(url, adminKey)
    },
  }
}
