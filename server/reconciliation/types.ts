import type { CopilotSurface } from '../../shared/usage/copilot-surface'
import type { BillingDiagnostics } from './adapters/github-app-billing'


export type ReconcileProvider = 'anthropic' | 'github'

export type UnitType = 'tokens' | 'ai-credits'

export type SpendClass = 'billed' | 'estimated' | 'indicative'

export type IndicativeReason =
  | 'personal-subscription'
  | 'chargeback-exempt'
  | 'nfr-demo'
  | 'unknown-org'
  | 'copilot-pre-billing'

export type ReconcileCategory =
  | 'model_tokens'
  | 'copilot_interactive'
  | 'copilot_code_review'
  | 'copilot_coding_agent'
  | 'web_search'
  | 'code_execution'
  | 'priority_tier'

export type ReconcileSubject =
  | { kind: 'teammate'; teammateId: string }
  | { kind: 'org'; costOwningUnitId: string | null }

export interface ReconciledLine {
  provider: ReconcileProvider
  enterpriseRef: string
  licenseOrg: string | null
  periodDate: string
  subject: ReconcileSubject
  category: ReconcileCategory
  unit: { quantity: number; unitType: UnitType }
  facets?: { gross: number; discount: number; net: number }
  rateUsdPerUnit: string
  amountUsd: string
  spendClass: SpendClass
  indicativeReason?: IndicativeReason
  surfaces?: CopilotSurface[]
  raw: unknown
}

export interface AdapterPullOptions {
  startDate: string
  endDate: string
  // why(invariant): the worker resolves its clock once and ships it, so the adapter never reads its own for month eligibility.
  now?: Date
}

// why(invariant): only a login-day fetched whole and valid may replace stored rows; logins are lower case.
export interface LoginDayAssertions {
  enterpriseRef: string
  asserted: Map<string, Set<string>>
  failed: number
  // why(invariant): a day the pull asked for is visited even when nothing came back, so the rows it left as stored are counted.
  days?: string[]
  // why(invariant): a person with a login that failed holds their day, even before any stored row links that login to the others.
  heldTeammates?: Map<string, Set<string>>
}

export interface AdapterPullResult {
  lines: ReconciledLine[]
  assertions: LoginDayAssertions
  billing?: BillingDiagnostics
}

export interface Adapter {
  readonly provider: ReconcileProvider
  readonly enterpriseRef: string
  pull(opts: AdapterPullOptions): Promise<ReconciledLine[]>
  pullWithAssertions?(opts: AdapterPullOptions): Promise<AdapterPullResult>
}

export interface ReconcileResult {
  linesProcessed: number
  recordsWritten: number
  over: number
  under: number
  matched: number
  skippedUnresolved: number
  skippedInvalid: number
  superseded: number
  unasserted: number
  held: number
  changedDays: string[]
}
