import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../../drizzle/schema'
import type { GithubAppBillingDay, GithubUsageItem, OrgSeatsPullDiagnostics } from './github-client'
import { rawHasBillingItemsSql } from '../billing-items-sql'

type Db = PostgresJsDatabase<typeof schema>

// why(provider): billing and the metrics report price the same credits; a real person-day matched to the cent, so only settlement lag or a partial day separates them. 1 credit is a cent, the ledger's own match epsilon; 1% keeps float and rounding noise on a large day from reading as a mismatch while a lagging day (hours missing) still holds.
export const BILLING_TOLERANCE_MIN_CREDITS = 1
export const BILLING_TOLERANCE_RELATIVE = 0.01

// why(perf): GitHub's secondary limit allows about 100 concurrent requests; 8 keeps one worker run well under it and under the per-token primary budget.
export const BILLING_CONCURRENCY = 8
// why(perf): the run-worker gateway answers 504 near 120 s and the sync still reconciles after the pull, so billing stops starting calls at 60 s and the rest waits for the next hourly run.
export const BILLING_BUDGET_MS = 60_000

export function billingWithinTolerance(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(BILLING_TOLERANCE_MIN_CREDITS, BILLING_TOLERANCE_RELATIVE * Math.max(a, b))
}

export type BillingFetch =
  | { status: 'ok'; items: GithubUsageItem[]; credits: number; usd: number }
  | { status: 'failed'; reason: 'denied' | 'error' | 'incomplete' }

export type PersonDayReason =
  | 'billing-empty'
  | 'disagrees'
  | 'billing-failed'
  | 'billing-denied'
  | 'billing-deferred'
  | 'metrics-unreadable'

export type PersonDayDecision =
  | { action: 'split' }
  | { action: 'zero' }
  | { action: 'none' }
  | { action: 'hold'; reason: PersonDayReason }
  | { action: 'metrics'; reason?: PersonDayReason }

// why(invariant): absent means a complete report does not list the person; unknown means the report or the person's record could not be read, so nothing can be compared.
export type MetricsState = { kind: 'absent' } | { kind: 'unknown' } | { kind: 'value'; credits: number }

// why(invariant): a person-day changes only on a complete billing pull that agrees with metrics; anything else keeps what is stored, and the metrics line is written only where nothing is stored (or billing is not readable at all and no split is stored).
export function decideBillingPersonDay(args: {
  billing: BillingFetch | undefined
  metrics: MetricsState
  storedSplit: boolean
  storedAny: boolean
  attempted: boolean
}): PersonDayDecision {
  const { billing, metrics, storedSplit, storedAny } = args
  const keep = (reason: PersonDayReason): PersonDayDecision =>
    storedSplit || (storedAny && reason !== 'billing-denied') ? { action: 'hold', reason } : { action: 'metrics', reason }
  if (!args.attempted) return storedSplit ? { action: 'hold', reason: 'billing-deferred' } : { action: 'metrics' }
  if (!billing) return keep('billing-deferred')
  if (billing.status === 'failed') return keep(billing.reason === 'denied' ? 'billing-denied' : 'billing-failed')
  if (metrics.kind === 'unknown') return keep('metrics-unreadable')
  if (billing.credits <= 0) {
    if (metrics.kind === 'absent') return { action: 'none' }
    return metrics.credits === 0 ? { action: 'zero' } : keep('billing-empty')
  }
  if (metrics.kind === 'absent' || billingWithinTolerance(billing.credits, metrics.credits)) return { action: 'split' }
  return keep('disagrees')
}

export interface BillingDiagnostics {
  attemptedDays: number
  calls: number
  splitPersonDays: number
  heldPersonDays: number
  fallbackPersonDays: number
  deferredCalls: number
  permissionDenied: boolean
  rosterListed: boolean
  rosterIncomplete: boolean
  reasons: Record<string, number>
  unresolved: Array<{ day: string; credits: number; usd: number }>
}

export function newBillingDiagnostics(): BillingDiagnostics {
  return {
    attemptedDays: 0,
    calls: 0,
    splitPersonDays: 0,
    heldPersonDays: 0,
    fallbackPersonDays: 0,
    deferredCalls: 0,
    permissionDenied: false,
    rosterListed: false,
    rosterIncomplete: false,
    reasons: {},
    unresolved: [],
  }
}

export interface AppBillingClient {
  getUserDayBilling?: (login: string, date: { year: number; month: number; day: number }) => Promise<GithubAppBillingDay>
  getEnterpriseDayBilling?: (date: { year: number; month: number; day: number }) => Promise<GithubAppBillingDay>
  listOrgCopilotSeatsWithDiagnostics?: (org: string) => Promise<OrgSeatsPullDiagnostics>
}

export interface BillingDayInput {
  iso: string
  year: number
  month: number
  day: number
  metricsLogins: string[]
}

export interface BillingCollected {
  results: Map<string, BillingFetch>
  attempted: Set<string>
  storedSplit: Set<string>
  storedAny: Set<string>
  diag: BillingDiagnostics
}

export const billingKey = (day: string, login: string) => `${day}|${login.toLowerCase()}`

function firstOfMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`
}

// why(invariant): billing is read for open months from the month before this one onward; a closed month stays as stored, and older history stays at day grain.
export async function billingEligibleDays(db: Db, days: string[], now: Date): Promise<Set<string>> {
  const floor = (() => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    return d.toISOString().slice(0, 10)
  })()
  const closed = new Set(
    (await db.execute<{ m: string }>(sql`SELECT period_month::text AS m FROM reporting_snapshot WHERE closed_at IS NOT NULL`)).map((r) => r.m),
  )
  return new Set(days.filter((d) => d >= floor && !closed.has(firstOfMonth(d))))
}

export async function storedPersonDays(
  db: Db,
  enterpriseRef: string,
  start: string,
  end: string,
): Promise<{ split: Set<string>; any: Set<string> }> {
  const rows = await db.execute<{ day: string; teammate_id: string; split: boolean }>(sql`
    SELECT r.period_date::text AS day, r.teammate_id::text AS teammate_id, bool_or(${rawHasBillingItemsSql('r')}) AS split
      FROM reconciliation_record r
     WHERE r.provider = 'github' AND r.scope = 'teammate' AND r.enterprise_ref = ${enterpriseRef}
       AND r.status IN ('proposed', 'applied') AND r.teammate_id IS NOT NULL
       AND r.period_date >= ${start}::date AND r.period_date <= ${end}::date
     GROUP BY r.period_date, r.teammate_id`)
  return {
    any: new Set(rows.map((r) => `${r.day}|${r.teammate_id}`)),
    split: new Set(rows.filter((r) => r.split).map((r) => `${r.day}|${r.teammate_id}`)),
  }
}

// why(invariant): the head of the queue must not be the same held person-days every run, so each hour draws its own order; person-days with no split yet still go before refreshes.
export function orderBillingTasks<T>(tasks: T[], hasSplit: (t: T) => boolean, seed: number): T[] {
  let x = seed >>> 0
  const rand = () => {
    x = (x + 0x6d2b79f5) >>> 0
    let r = Math.imul(x ^ (x >>> 15), 1 | x)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
  const shuffle = (list: T[]) => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      ;[list[i], list[j]] = [list[j]!, list[i]!]
    }
    return list
  }
  return [...shuffle(tasks.filter((t) => !hasSplit(t))), ...shuffle(tasks.filter(hasSplit))]
}

async function seatHolderLogins(
  db: Db,
  client: AppBillingClient,
  enterpriseRef: string,
  diag: BillingDiagnostics,
): Promise<Set<string> | null> {
  if (!client.listOrgCopilotSeatsWithDiagnostics) return null
  const orgs = await db.execute<{ org: string }>(sql`
    SELECT po.external_org_id AS org
      FROM provider_org po JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
     WHERE po.provider = 'github' AND lower(pe.external_id) = lower(${enterpriseRef})
     ORDER BY po.external_org_id`)
  if (orgs.length === 0) return null
  const logins = new Set<string>()
  let listedAny = false
  for (const { org } of orgs) {
    try {
      const pull = await client.listOrgCopilotSeatsWithDiagnostics(org)
      if (!pull.installed) {
        diag.rosterIncomplete = true
        continue
      }
      listedAny = true
      for (const s of pull.seats) logins.add(s.login.toLowerCase())
      if (pull.pagesCapped || pull.rosterIncomplete) diag.rosterIncomplete = true
    } catch {
      diag.rosterIncomplete = true
    }
  }
  diag.rosterListed = listedAny
  return listedAny ? logins : null
}

async function runLimited<T>(items: T[], limit: number, stop: () => boolean, fn: (item: T) => Promise<void>): Promise<number> {
  let next = 0
  let started = 0
  const worker = async () => {
    while (next < items.length && !stop()) {
      const item = items[next++]!
      started += 1
      await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return items.length - started
}

export interface CollectOptions {
  concurrency?: number
  budgetMs?: number
  clock?: () => number
}

// why(perf): the per-person queue gets this share of the budget, so the roster read for people the metrics report never lists is reached on every run.
export const BILLING_STAGE1_SHARE = 0.7
// why(invariant): any remainder the unfiltered enterprise day holds beyond the people read is looked for and reported; only float noise is ignored.
export const BILLING_REMAINDER_EPSILON_CREDITS = 0.001

export async function collectAppBilling(a: {
  db: Db
  client: AppBillingClient
  enterpriseRef: string
  days: BillingDayInput[]
  allDays: string[]
  now: Date
  identityByLogin: ReadonlyMap<string, string>
  opts?: CollectOptions
}): Promise<BillingCollected> {
  const { db, client, enterpriseRef } = a
  const diag = newBillingDiagnostics()
  const results = new Map<string, BillingFetch>()
  const attempted = new Set<string>()
  const sortedDays = [...a.allDays].sort()
  const stored =
    sortedDays.length === 0
      ? { split: new Set<string>(), any: new Set<string>() }
      : await storedPersonDays(db, enterpriseRef, sortedDays[0]!, sortedDays.at(-1)!)
  const storedSplit = stored.split
  const out = (): BillingCollected => ({ results, attempted, storedSplit, storedAny: stored.any, diag })
  if (!client.getUserDayBilling || a.days.length === 0) return out()

  const eligible = await billingEligibleDays(db, a.days.map((d) => d.iso), a.now)
  const days = a.days.filter((d) => eligible.has(d.iso))
  if (days.length === 0) return out()
  diag.attemptedDays = days.length

  const clock = a.opts?.clock ?? Date.now
  const budget = a.opts?.budgetMs ?? BILLING_BUDGET_MS
  const started = clock()
  const limit = a.opts?.concurrency ?? BILLING_CONCURRENCY
  let denied = false
  const stop = () => denied || clock() >= started + budget
  const stopStage1 = () => denied || clock() >= started + budget * BILLING_STAGE1_SHARE

  const fetchPerson = async (day: BillingDayInput, login: string) => {
    const key = billingKey(day.iso, login)
    attempted.add(key)
    diag.calls += 1
    try {
      const r = await client.getUserDayBilling!(login, day)
      if (!r.complete) {
        results.set(key, { status: 'failed', reason: 'incomplete' })
        return
      }
      const credits = r.usageItems.reduce((n, i) => n + i.grossQuantity, 0)
      const usd = r.usageItems.reduce((n, i) => n + i.grossAmount, 0)
      results.set(key, { status: 'ok', items: r.usageItems, credits, usd })
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode
      if (status === 401 || status === 403) {
        denied = true
        diag.permissionDenied = true
        results.set(key, { status: 'failed', reason: 'denied' })
      } else {
        results.set(key, { status: 'failed', reason: 'error' })
      }
    }
  }

  const stage1 = orderBillingTasks(
    days.flatMap((d) => d.metricsLogins.map((login) => ({ day: d, login }))),
    (x) => storedSplit.has(`${x.day.iso}|${a.identityByLogin.get(x.login)}`),
    Math.floor(a.now.getTime() / 3_600_000),
  )
  diag.deferredCalls += await runLimited(stage1, limit, stopStage1, (t) => fetchPerson(t.day, t.login))

  const roster = denied ? null : await seatHolderLogins(db, client, enterpriseRef, diag)

  for (const day of days) {
    if (stop()) break
    let enterpriseCredits: number | undefined
    let enterpriseUsd = 0
    if (client.getEnterpriseDayBilling) {
      diag.calls += 1
      try {
        const e = await client.getEnterpriseDayBilling(day)
        if (e.complete) {
          enterpriseCredits = e.usageItems.reduce((n, i) => n + i.grossQuantity, 0)
          enterpriseUsd = e.usageItems.reduce((n, i) => n + i.grossAmount, 0)
        }
      } catch (err) {
        const status = (err as { statusCode?: number })?.statusCode
        if (status === 401 || status === 403) {
          denied = true
          diag.permissionDenied = true
        }
      }
    }
    const sumOk = () => {
      let credits = 0
      let usd = 0
      for (const [key, r] of results) {
        if (key.startsWith(`${day.iso}|`) && r.status === 'ok') {
          credits += r.credits
          usd += r.usd
        }
      }
      return { credits, usd }
    }
    const remainderOf = () => (enterpriseCredits === undefined ? undefined : enterpriseCredits - sumOk().credits)
    const material = (r: number | undefined) => r === undefined || r > BILLING_REMAINDER_EPSILON_CREDITS

    // why(provider): a seat holder with no metrics row may still carry code-review money, so the rest of the roster is read only when the unfiltered enterprise day is not already explained by the people read.
    if (roster && material(remainderOf()) && !stop()) {
      const known = new Set(day.metricsLogins)
      const rest = [...roster].filter((login) => a.identityByLogin.has(login) && !known.has(login))
      diag.deferredCalls += await runLimited(rest, limit, stop, (login) => fetchPerson(day, login))
    }
    const r = remainderOf()
    if (r !== undefined && material(r) && enterpriseCredits !== undefined) {
      diag.unresolved.push({ day: day.iso, credits: r, usd: Math.max(0, enterpriseUsd - sumOk().usd) })
    }
  }
  return out()
}
