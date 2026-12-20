import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../../drizzle/schema'
import type {
  Adapter,
  AdapterPullOptions,
  AdapterPullResult,
  LoginDayAssertions,
  ReconciledLine,
  ReconcileCategory,
  SpendClass,
  IndicativeReason,
} from '../types'
import type { AdapterScope } from './registry'
import { GithubCopilotClient, type GithubSeat, type GithubUsageItem, type UserDailyCredits } from './github-client'
import {
  billingKey,
  collectAppBilling,
  decideBillingPersonDay,
  type AppBillingClient,
  type BillingDiagnostics,
  type CollectOptions,
  type MetricsState,
} from './github-app-billing'
import { GithubAppAuth } from './github-app-auth'
import { reconciledTeammateLine } from './teammate-line'
import { metricsSurfaces, surfaceForCategory } from '../../../shared/usage/copilot-surface'
import { createGovernanceKeyCache, resolveGithubGovernanceKey } from '../governance-keys'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../../governance/verdict'

type Db = PostgresJsDatabase<typeof schema>

const AIC_USD_RATE = 0.01

const CODING_AGENT_SKU = /coding[\s_-]?agent|padawan|cloud[\s_-]?agent/i
const CODE_REVIEW_LABEL = /code[\s_-]?review/i

export function categoriseSku(item: GithubUsageItem): ReconcileCategory {
  if (CODING_AGENT_SKU.test(`${item.product ?? ''} ${item.sku ?? ''}`)) return 'copilot_coding_agent'
  if (CODE_REVIEW_LABEL.test(`${item.model ?? ''} ${item.product ?? ''} ${item.sku ?? ''}`)) {
    return 'copilot_code_review'
  }
  return 'copilot_interactive'
}

export function seatLicenseOrg(seat: GithubSeat): string | null {
  if (seat.organization?.login) return seat.organization.login
  const team = seat.assigning_team
  if (typeof team === 'string') return team
  if (team && typeof team === 'object' && 'name' in team) return team.name
  return null
}

export interface DayKey {
  iso: string
  year: number
  month: number
  day: number
}

export function enumerateDays(startDate: string, endDate: string): DayKey[] {
  const out: DayKey[] = []
  const start = new Date(`${startDate}T00:00:00.000Z`)
  const end = new Date(`${endDate}T00:00:00.000Z`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return out
  for (let d = new Date(start), guard = 0; d <= end && guard < 400; d.setUTCDate(d.getUTCDate() + 1), guard++) {
    out.push({
      iso: d.toISOString().slice(0, 10),
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
    })
  }
  return out
}

interface CategoryAgg {
  items: GithubUsageItem[]
  gross: number
  discount: number
  net: number
  grossAmount: number
}

export function normaliseSeatDay(args: {
  enterpriseRef: string
  teammateId: string
  licenseOrg: string | null
  periodDate: string
  chargebackExempt: boolean
  usageItems: GithubUsageItem[]
  login: string
}): ReconciledLine[] {
  const byCategory = new Map<ReconcileCategory, CategoryAgg>()
  for (const item of args.usageItems) {
    const category = categoriseSku(item)
    const agg = byCategory.get(category) ?? { items: [], gross: 0, discount: 0, net: 0, grossAmount: 0 }
    agg.items.push(item)
    agg.gross += item.grossQuantity
    agg.discount += item.discountQuantity
    agg.net += item.netQuantity
    agg.grossAmount += item.grossAmount
    byCategory.set(category, agg)
  }

  const lines: ReconciledLine[] = []
  for (const [category, agg] of byCategory) {
    if (agg.gross <= 0) continue
    const rate = agg.grossAmount / agg.gross
    const spendClass: SpendClass = 'indicative'
    const indicativeReason: IndicativeReason = args.chargebackExempt
      ? 'chargeback-exempt'
      : 'copilot-pre-billing'

    lines.push(
      reconciledTeammateLine({
        provider: 'github',
        enterpriseRef: args.enterpriseRef,
        periodDate: args.periodDate,
        teammateId: args.teammateId,
        category,
        quantity: agg.gross,
        unitType: 'ai-credits',
        amountUsd: agg.grossAmount,
        rateUsdPerUnit: rate,
        spendClass,
        indicativeReason,
        licenseOrg: args.licenseOrg,
        facets: { gross: agg.gross, discount: agg.discount, net: agg.net },
        surfaces: [surfaceForCategory(category)],
        raw: { login: args.login, licenseOrg: args.licenseOrg, periodDate: args.periodDate, category, items: agg.items },
      }),
    )
  }
  return lines
}

export function normaliseMetricsCreditLine(args: {
  enterpriseRef: string
  teammateId: string
  periodDate: string
  credits: number
  login: string
  chargebackExempt: boolean
  raw: unknown
}): ReconciledLine {
  return reconciledTeammateLine({
    provider: 'github',
    enterpriseRef: args.enterpriseRef,
    periodDate: args.periodDate,
    teammateId: args.teammateId,
    category: 'copilot_interactive',
    quantity: args.credits,
    unitType: 'ai-credits',
    amountUsd: args.credits * AIC_USD_RATE,
    rateUsdPerUnit: AIC_USD_RATE,
    spendClass: 'indicative',
    indicativeReason: args.chargebackExempt ? 'chargeback-exempt' : 'copilot-pre-billing',
    licenseOrg: null,
    facets: { gross: args.credits, discount: 0, net: args.credits },
    surfaces: metricsSurfaces(args.raw),
    raw: { login: args.login, periodDate: args.periodDate, credits: args.credits, record: args.raw },
  })
}

export async function resolveGithubRoster(
  db: PostgresJsDatabase<Record<string, unknown>>,
  enterpriseRef: string,
): Promise<Map<string, string>> {
  const rows = await db.execute<{ login: string; teammate_id: string }>(sql`
    SELECT DISTINCT ON (lower(identifier))
           lower(identifier) AS login, teammate_id::text AS teammate_id
    FROM teammate_identity_map
    WHERE system = 'github'
      AND (lower(enterprise_slug) = lower(${enterpriseRef}) OR enterprise_slug IS NULL)
    ORDER BY lower(identifier), (enterprise_slug IS NULL) ASC
  `)
  const map = new Map<string, string>()
  for (const r of rows) map.set(r.login, r.teammate_id)
  return map
}

export async function resolveGithubSelfOnlyLogins(
  db: PostgresJsDatabase<Record<string, unknown>>,
  enterpriseRef: string,
): Promise<Map<string, string>> {
  const rows = await db.execute<{ login: string; email: string }>(sql`
    SELECT DISTINCT ON (lower(s.identifier)) lower(s.identifier) AS login, t.email
    FROM teammate_identity_map s
    JOIN teammate t ON t.id = s.teammate_id
    WHERE s.system = 'github' AND s.enterprise_slug IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM teammate_identity_map e
        WHERE e.system = 'github' AND lower(e.enterprise_slug) = lower(${enterpriseRef})
          AND lower(e.identifier) = lower(s.identifier))
    ORDER BY lower(s.identifier), s.id
  `)
  return new Map(rows.map((r) => [r.login, r.email]))
}

export async function resolveEnterpriseForOrg(
  db: Db,
  githubOrg: string | null | undefined,
): Promise<string | null> {
  if (!githubOrg) return null
  const org = githubOrg.trim()
  if (!org) return null
  const rows = await db.execute<{ external_id: string }>(sql`
    SELECT pe.external_id AS external_id
    FROM provider_org po
    JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = 'github'
      AND lower(po.external_org_id) = lower(${org})
      AND pe.provider = 'github'
    LIMIT 1
  `)
  const slug = rows[0]?.external_id
  return slug ? slug.toLowerCase() : null
}

type GithubPatClient = Pick<GithubCopilotClient, 'listSeats' | 'getAiCreditUsage'> &
  Partial<Pick<GithubCopilotClient, 'listSeatsWithDiagnostics'>>
type GithubAppClient = Pick<GithubCopilotClient, 'getUserDailyCredits'> &
  Partial<Pick<GithubCopilotClient, 'getUserDailyReport'>> &
  AppBillingClient

function newAssertions(enterpriseRef: string, days: DayKey[] = []): LoginDayAssertions {
  return { enterpriseRef, asserted: new Map(), failed: 0, days: days.map((d) => d.iso), heldTeammates: new Map() }
}

function holdTeammateDay(a: LoginDayAssertions, day: string, teammateId: string): void {
  a.failed += 1
  const held = a.heldTeammates ?? new Map<string, Set<string>>()
  a.heldTeammates = held
  const set = held.get(day) ?? new Set<string>()
  set.add(teammateId)
  held.set(day, set)
}

function assertLoginDay(a: LoginDayAssertions, day: string, login: string): void {
  const set = a.asserted.get(day) ?? new Set<string>()
  set.add(login.toLowerCase())
  a.asserted.set(day, set)
}

class GithubAdapter implements Adapter {
  readonly provider = 'github' as const
  readonly enterpriseRef: string
  private readonly patClient?: GithubPatClient
  private readonly appClient?: GithubAppClient

  constructor(
    private readonly db: Db,
    scope: AdapterScope,
    clientOverride?: GithubPatClient | GithubAppClient,
    private readonly billingOpts?: CollectOptions,
  ) {
    this.enterpriseRef = scope.externalRef
    if (scope.credential.kind === 'github-app') {
      this.appClient =
        (clientOverride as GithubAppClient | undefined) ??
        GithubCopilotClient.withApp(
          scope.externalRef,
          new GithubAppAuth(scope.credential.appId!, scope.credential.value),
        )
    } else {
      this.patClient =
        (clientOverride as GithubPatClient | undefined) ??
        GithubCopilotClient.withPat(scope.externalRef, scope.credential.value)
    }
  }

  private async resolveRoster(): Promise<Map<string, string>> {
    return resolveGithubRoster(this.db, this.enterpriseRef)
  }

  async pull(opts: AdapterPullOptions): Promise<ReconciledLine[]> {
    return (await this.pullWithAssertions(opts)).lines
  }

  async pullWithAssertions(opts: AdapterPullOptions): Promise<AdapterPullResult> {
    const days = enumerateDays(opts.startDate, opts.endDate)
    if (days.length === 0) return { lines: [], assertions: newAssertions(this.enterpriseRef) }
    return this.appClient ? this.pullAppMetrics(days, opts.now ?? new Date(), this.billingOpts) : this.pullPatBilling(days)
  }

  private async pullPatBilling(days: DayKey[]): Promise<AdapterPullResult> {
    const [roster, identityByLogin, ctx] = await Promise.all([
      this.patClient!.listSeatsWithDiagnostics
        ? this.patClient!.listSeatsWithDiagnostics()
        : this.patClient!.listSeats().then((seats) => ({ seats, rosterIncomplete: false, pagesCapped: false, shortPageBreak: false })),
      this.resolveRoster(),
      loadGovernanceResolutionContext(this.db),
    ])
    const govKeyCache = createGovernanceKeyCache()
    const lines: ReconciledLine[] = []
    const assertions = newAssertions(this.enterpriseRef, days)
    const seats = roster.seats
    // why(invariant): a seat list cut short leaves people unfetched, so the pull counts the gap and a backfill over it cannot succeed.
    if (roster.rosterIncomplete || roster.pagesCapped || roster.shortPageBreak) {
      assertions.failed += days.length
      console.warn(`[github-adapter] ${this.enterpriseRef} seat list was incomplete; people it left out keep their days as stored`)
    }

    // why(provider): ai_credit/usage is per-user across orgs: stage it once per login, or the engine sums it once per seat.
    const seenLogins = new Set<string>()

    for (const seat of seats) {
      const login = seat.assignee.login
      if (seenLogins.has(login.toLowerCase())) continue
      seenLogins.add(login.toLowerCase())
      const teammateId = identityByLogin.get(login.toLowerCase())
      if (!teammateId) continue

      const licenseOrg = seatLicenseOrg(seat)
      const govKey = await resolveGithubGovernanceKey(this.db, govKeyCache, {
        enterpriseSlug: this.enterpriseRef,
        licenseOrg,
      })
      const chargebackExempt = resolveGithubVerdict(ctx, {
        providerEnterpriseId: govKey.providerEnterpriseId,
        enterpriseSlug: this.enterpriseRef,
        licenseOrg,
      }).exempt

      for (const day of days) {
        let usage
        try {
          usage = await this.patClient!.getAiCreditUsage(login, day)
        } catch (err) {
          holdTeammateDay(assertions, day.iso, teammateId)
          console.warn(`[github-adapter] ${this.enterpriseRef} ai_credit/usage failed for a seat on ${day.iso}: ${String(err)}`)
          continue
        }
        // why(invariant): only a whole, valid day may replace what is stored; its lines still go to the engine, which holds their group.
        if (usage.complete === false) {
          holdTeammateDay(assertions, day.iso, teammateId)
          console.warn(`[github-adapter] ${this.enterpriseRef} ai_credit/usage for a seat on ${day.iso} was incomplete or invalid; its day is left as stored`)
        } else {
          assertLoginDay(assertions, day.iso, login)
        }
        lines.push(
          ...normaliseSeatDay({
            enterpriseRef: this.enterpriseRef,
            teammateId,
            licenseOrg,
            periodDate: day.iso,
            chargebackExempt,
            usageItems: usage.usageItems,
            login,
          }),
        )
      }
    }
    return { lines, assertions }
  }

  private async pullAppMetrics(days: DayKey[], now: Date, billingOpts?: CollectOptions): Promise<AdapterPullResult> {
    const [identityByLogin, ctx] = await Promise.all([this.resolveRoster(), loadGovernanceResolutionContext(this.db)])
    const govKeyCache = createGovernanceKeyCache()
    const govKey = await resolveGithubGovernanceKey(this.db, govKeyCache, { enterpriseSlug: this.enterpriseRef })
    const chargebackExempt = resolveGithubVerdict(ctx, {
      providerEnterpriseId: govKey.providerEnterpriseId,
      enterpriseSlug: this.enterpriseRef,
      licenseOrg: null,
    }).exempt
    const lines: ReconciledLine[] = []
    const assertions = newAssertions(this.enterpriseRef, days)
    const client = this.appClient!

    const reports = new Map<string, { rows: UserDailyCredits[]; complete: boolean }>()
    for (const day of days) {
      try {
        if (client.getUserDailyReport) {
          reports.set(day.iso, await client.getUserDailyReport(day.iso))
        } else {
          reports.set(day.iso, { rows: await client.getUserDailyCredits(day.iso), complete: true })
        }
      } catch (err) {
        assertions.failed += 1
        const detail = (err as { data?: { detail?: string } })?.data?.detail ?? String(err)
        console.warn(`[github-adapter] ${this.enterpriseRef} metrics users-1-day failed on ${day.iso}: ${detail}`)
      }
    }

    const billed = await collectAppBilling({
      db: this.db,
      client,
      enterpriseRef: this.enterpriseRef,
      days: days
        .filter((d) => reports.has(d.iso))
        .map((d) => ({
          ...d,
          metricsLogins: [...new Set(reports.get(d.iso)!.rows.map((r) => r.login.toLowerCase()).filter((l) => identityByLogin.has(l)))],
        })),
      allDays: days.map((d) => d.iso),
      now,
      identityByLogin,
      opts: billingOpts,
    })
    const diag = billed.diag

    for (const day of days) {
      const report = reports.get(day.iso)
      if (!report) continue
      const { rows, complete } = report
      if (!complete) {
        assertions.failed += 1
        console.warn(`[github-adapter] ${this.enterpriseRef} metrics users-1-day on ${day.iso} has an unreadable or misdated record; the day is left as stored`)
      }
      const metrics = new Map<string, { teammateId: string; rows: UserDailyCredits[] }>()
      for (const row of rows) {
        const key = row.login.toLowerCase()
        const teammateId = identityByLogin.get(key)
        if (!teammateId) continue
        const entry = metrics.get(key) ?? { teammateId, rows: [] }
        entry.rows.push(row)
        metrics.set(key, entry)
      }
      const billedLogins = [...billed.results.keys()].filter((k) => k.startsWith(`${day.iso}|`)).map((k) => k.slice(day.iso.length + 1))
      for (const login of new Set([...metrics.keys(), ...billedLogins])) {
        const teammateId = identityByLogin.get(login)!
        const mine = metrics.get(login)?.rows ?? []
        const usable = mine.length > 0 && mine.every((r) => Number.isFinite(r.credits) && r.credits >= 0)
        const metricsState: MetricsState = !complete
          ? { kind: 'unknown' }
          : mine.length === 0
            ? { kind: 'absent' }
            : usable
              ? { kind: 'value', credits: mine.reduce((n, r) => n + r.credits, 0) }
              : { kind: 'unknown' }
        const key = billingKey(day.iso, login)
        const decision = decideBillingPersonDay({
          billing: billed.results.get(key),
          metrics: metricsState,
          storedSplit: billed.storedSplit.has(`${day.iso}|${teammateId}`),
          storedAny: billed.storedAny.has(`${day.iso}|${teammateId}`),
          attempted: billed.attempted.has(key),
        })
        if (decision.action === 'split' || decision.action === 'zero') {
          assertLoginDay(assertions, day.iso, login)
          if (decision.action === 'split') {
            diag.splitPersonDays += 1
            const result = billed.results.get(key)
            if (result?.status === 'ok') {
              lines.push(...this.splitLines(result.items, { teammateId, login, day: day.iso, chargebackExempt, record: mine[0]?.raw }))
            }
          }
          continue
        }
        if (decision.action === 'hold') {
          diag.heldPersonDays += 1
          diag.reasons[decision.reason] = (diag.reasons[decision.reason] ?? 0) + 1
          holdTeammateDay(assertions, day.iso, teammateId)
          continue
        }
        if (decision.action === 'none') continue
        if (decision.reason) {
          diag.fallbackPersonDays += 1
          diag.reasons[decision.reason] = (diag.reasons[decision.reason] ?? 0) + 1
        }
        if (mine.length === 0) continue
        if (!usable) {
          holdTeammateDay(assertions, day.iso, teammateId)
          continue
        }
        if (complete) assertLoginDay(assertions, day.iso, login)
        for (const { credits, raw, login: rawLogin } of mine) {
          if (credits <= 0) continue
          lines.push(
            normaliseMetricsCreditLine({
              enterpriseRef: this.enterpriseRef,
              teammateId,
              periodDate: day.iso,
              credits,
              login: rawLogin,
              chargebackExempt,
              raw,
            }),
          )
        }
      }
    }
    this.logBilling(diag)
    return { lines, assertions, billing: diag }
  }

  // why(invariant): the metrics record rides on one line per person-day, or the transform would count its interactions and harness tokens once per surface.
  private splitLines(
    items: GithubUsageItem[],
    a: { teammateId: string; login: string; day: string; chargebackExempt: boolean; record: unknown },
  ): ReconciledLine[] {
    const lines = normaliseSeatDay({
      enterpriseRef: this.enterpriseRef,
      teammateId: a.teammateId,
      licenseOrg: null,
      periodDate: a.day,
      chargebackExempt: a.chargebackExempt,
      usageItems: items,
      login: a.login,
    })
    for (const l of lines) l.raw = { ...(l.raw as object), via: 'app-billing' }
    const order: ReconcileCategory[] = ['copilot_interactive', 'copilot_code_review', 'copilot_coding_agent']
    const carrier = order.map((c) => lines.find((l) => l.category === c)).find((l) => l !== undefined)
    if (carrier && a.record) carrier.raw = { ...(carrier.raw as object), record: a.record }
    return lines
  }

  private logBilling(d: BillingDiagnostics): void {
    if (d.permissionDenied) {
      console.warn(`[github-adapter] ${this.enterpriseRef} billing read refused: the GitHub App needs the Enterprise permission "enterprise_billing: read" for money by surface; days with no split keep the metrics line, days with one keep it as stored`)
    }
    if (d.heldPersonDays + d.fallbackPersonDays > 0 || d.deferredCalls > 0) {
      console.warn(`[github-adapter] ${this.enterpriseRef} billing: ${d.splitPersonDays} person-day(s) split, ${d.heldPersonDays} held as stored, ${d.fallbackPersonDays} on the metrics line, ${d.deferredCalls} call(s) left for the next run; reasons ${JSON.stringify(d.reasons)}`)
    }
    for (const u of d.unresolved) {
      console.warn(`[github-adapter] ${this.enterpriseRef} billed, person unresolved: ${u.credits.toFixed(2)} credits ($${u.usd.toFixed(2)}) on ${u.day} are in GitHub's enterprise day and in no listed person's`)
    }
    if (d.attemptedDays > 0 && !d.rosterListed) {
      console.warn(`[github-adapter] ${this.enterpriseRef} billing: the App could not list Copilot seat holders (needs the license-org installation); only people in the metrics report were billed`)
    }
  }
}

export function createGithubAdapter(db: Db, scope: AdapterScope): Adapter {
  return new GithubAdapter(db, scope)
}

export function createGithubAdapterWithClient(
  db: Db,
  scope: AdapterScope,
  client: GithubPatClient | GithubAppClient,
  billingOpts?: CollectOptions,
): Adapter {
  return new GithubAdapter(db, scope, client, billingOpts)
}
