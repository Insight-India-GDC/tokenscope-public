import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  createOpenAiWorkspaceClient,
  OpenAiWorkspaceApiError,
} from '../reconciliation/openai/client'
import { readOpenaiAdminKey } from '../reconciliation/credentials'
import {
  persistOpenAiWorkspaceSlice,
  type WorkspaceConfig,
  type WorkspaceTransaction,
} from '../reconciliation/openai/workspace-slice'

type Db = PostgresJsDatabase<typeof schema>
const dayMs = 86_400_000
const defaultWindowDays = 4
const maxWindowDays = 7

type PullFailure =
  | 'configuration'
  | 'plan-mismatch'
  | 'provider-unavailable'
  | 'provider-denied'
  | 'rate-limited'
  | 'storage-unavailable'
type WorkspaceFailure = { connectionId: string; category: PullFailure; httpStatus?: number }
interface ProviderOptions {
  now?: Date
  startingAt?: string
  endingAt?: string
  externalOrgId?: string
  baseUrl?: string
  pageSize?: number
  afterPersist?: (
    tx: WorkspaceTransaction,
    connectionId: string,
    days: string[],
  ) => Promise<unknown>
}

function closedDays(now: Date, startingAt?: string, endingAt?: string) {
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00Z')
  const end = endingAt ? new Date(endingAt + 'T00:00:00Z') : today
  const start = startingAt
    ? new Date(startingAt + 'T00:00:00Z')
    : new Date(end.getTime() - defaultWindowDays * dayMs)
  const count = (end.getTime() - start.getTime()) / dayMs
  if (!Number.isSafeInteger(count) || count < 1 || count > maxWindowDays || end > today) {
    throw new Error('OpenAI usage pull requires a window of one to seven closed UTC days.')
  }
  return {
    start,
    end,
    days: Array.from({ length: count }, (_, i) =>
      new Date(start.getTime() + i * dayMs).toISOString().slice(0, 10),
    ),
  }
}

async function pull(
  client: ReturnType<typeof createOpenAiWorkspaceClient>,
  start: Date,
  end: Date,
) {
  const [roster, userRows, workspaceRows] = await Promise.all([
    client.readMembers(),
    client.readUsage(start, end),
    client.readUsage(start, end, { group: 'workspace' }),
  ])
  return { roster, userRows, workspaceRows }
}

function contradictsPlan(
  slice: Awaited<ReturnType<typeof pull>>,
  plan: WorkspaceConfig['billingPlan'],
) {
  const clients = [...slice.userRows, ...slice.workspaceRows]
    .flatMap((row) => row.clients)
    .filter((client) => client.client_id.startsWith('CODEX_'))
  const selected = plan === 'enterprise-usd' ? 'cost_usd' : 'credits'
  const other = selected === 'cost_usd' ? 'credits' : 'cost_usd'
  return (
    clients.every((client) => client[selected] == null) &&
    clients.some((client) => (client[other] ?? 0) > 0)
  )
}

function describePullFailures(failures: WorkspaceFailure[]): string {
  return [
    ...new Set(
      failures.map(({ category, httpStatus }) =>
        httpStatus === undefined ? category : `${category} (HTTP ${httpStatus})`,
      ),
    ),
  ]
    .sort()
    .join(', ')
}

export async function runOpenAiWorkspaceSync(db: Db, opts: ProviderOptions = {}) {
  const now = opts.now ?? new Date()
  const { start, end, days } = closedDays(now, opts.startingAt, opts.endingAt)
  const connections = await db.execute<WorkspaceConfig>(sql`
    SELECT id::text AS id, external_id AS "externalId", credential_secret_name AS "credentialSecretName",
           openai_billing_plan AS "billingPlan"
      FROM provider_enterprise
     WHERE provider = 'openai' AND reconciliation_mode = 'reconciled'
       AND openai_billing_plan IN ('enterprise-usd', 'enterprise-credits')
       ${opts.externalOrgId ? sql`AND external_id = ${opts.externalOrgId}` : sql``}
     ORDER BY external_id
  `)

  const failures: WorkspaceFailure[] = []
  let daysWritten = 0
  let rowsWritten = 0
  let daysKeptPreviousPlan = 0
  let daysMissingClientBreakdown = 0
  let identityConflicts = 0
  for (const connection of connections) {
    const adminKey = readOpenaiAdminKey(connection.credentialSecretName)
    if (!adminKey) {
      failures.push({ connectionId: connection.id, category: 'configuration' })
      continue
    }
    let slice: Awaited<ReturnType<typeof pull>>
    try {
      slice = await pull(
        createOpenAiWorkspaceClient({
          workspaceId: connection.externalId,
          adminKey,
          baseUrl: opts.baseUrl,
          pageSize: opts.pageSize,
        }),
        start,
        end,
      )
    } catch (error) {
      const httpStatus = error instanceof OpenAiWorkspaceApiError ? error.status : undefined
      const category =
        httpStatus === 429
          ? 'rate-limited'
          : httpStatus === 401 || httpStatus === 403
            ? 'provider-denied'
            : 'provider-unavailable'
      failures.push({ connectionId: connection.id, category, httpStatus })
      continue
    }
    if (contradictsPlan(slice, connection.billingPlan)) {
      failures.push({ connectionId: connection.id, category: 'plan-mismatch' })
      continue
    }
    try {
      const written = await persistOpenAiWorkspaceSlice(
        db,
        { ...slice, connection, days, pulledAt: now },
        opts.afterPersist,
      )
      daysWritten += written.daysWritten
      rowsWritten += written.rowsWritten
      daysKeptPreviousPlan += written.daysKeptPreviousPlan
      daysMissingClientBreakdown += written.daysMissingClientBreakdown
      identityConflicts += written.identityConflicts
    } catch {
      failures.push({ connectionId: connection.id, category: 'storage-unavailable' })
    }
  }
  const partialFailure = failures.length > 0 && failures.length < connections.length
  return {
    workspaces: connections.length,
    daysWritten,
    rowsWritten,
    daysKeptPreviousPlan,
    daysMissingClientBreakdown,
    identityConflicts,
    failures,
    ...(partialFailure || daysMissingClientBreakdown > 0
      ? {
          conditions: {
            ...(partialFailure
              ? {
                  openaiPartialPull: {
                    severity: 'warning',
                    count: failures.length,
                    reason: describePullFailures(failures),
                  },
                }
              : {}),
            ...(daysMissingClientBreakdown > 0
              ? {
                  openaiMissingClientBreakdown: {
                    severity: 'warning',
                    count: daysMissingClientBreakdown,
                    reason: 'OpenAI returned usage totals without client breakdowns.',
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

export function failIfNoOpenAiWorkspaceRead(
  result: Awaited<ReturnType<typeof runOpenAiWorkspaceSync>>,
) {
  if (result.workspaces === 0 || result.failures.length < result.workspaces) return result
  const reasons = describePullFailures(result.failures)
  throw new Error(
    `No OpenAI workspace usage could be read: ${result.failures.length} failure(s): ${reasons}.`,
  )
}
