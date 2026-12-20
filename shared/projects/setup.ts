import type { GettingStarted } from './getting-started'

export interface BudgetEndRenewal {
  monthly_usd: string
  total_usd: string
  months: number
  from: string
  until: string
  first_day: string
  last_day: string
  recent: { months: number; average_usd: string } | null
}

export interface BudgetEndAlert {
  last_budget_day: string
  project_last_day: string | null
  days_left: number
  // why(invariant): null when there is nothing to renew (a $0 budget): the alert still shows, so the Inbox item it mirrors can be cleared with "It is meant to end".
  renewal: BudgetEndRenewal | null
}

export interface ProjectSetupResponse {
  today: string
  settled_through: string
  budget_end: BudgetEndAlert | null
  getting_started: GettingStarted | null
}
