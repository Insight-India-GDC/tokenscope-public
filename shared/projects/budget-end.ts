
import { shiftUtcDay } from '../reports/clock'

// why(invariant): the warning opens this many UTC days before the last budget day, on the page and in the Inbox alike.
export const BUDGET_END_WARN_DAYS = 14

export interface BudgetEndFacts {
  today: string
  lastBudgetDay: string | null
  openEnded: boolean
  projectLastDay: string | null
  projectEnded: boolean
  acknowledgedDay: string | null
}

export interface BudgetEndState {
  lastBudgetDay: string
  projectLastDay: string | null
  daysLeft: number
}

const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00.000Z`) / 86_400_000)

export function utcDaysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from)
}

// why(invariant): one rule for the worker and the project page, so the Inbox line and the page alert open and close together.
export function budgetEndsWithNothingAfter(f: BudgetEndFacts): BudgetEndState | null {
  if (f.projectEnded || f.openEnded || f.lastBudgetDay === null) return null
  if (f.acknowledgedDay === f.lastBudgetDay) return null
  // why(invariant): a project that has not ended and has no end date carries on past any budget day; one with an end date only when that end is later.
  if (f.projectLastDay !== null && f.projectLastDay <= f.lastBudgetDay) return null
  const daysLeft = utcDaysBetween(f.today, f.lastBudgetDay)
  if (daysLeft > BUDGET_END_WARN_DAYS) return null
  return { lastBudgetDay: f.lastBudgetDay, projectLastDay: f.projectLastDay, daysLeft }
}

const monthIndex = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1
const isMonthStart = (day: string): boolean => day.slice(8, 10) === '01'
const monthStartOf = (index: number): string => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`
const isUtcMidnight = (iso: string): boolean => /^T00:00:00(\.0+)?Z$/.test(iso.slice(10))

// why(invariant): a budget is in force in full in every UTC calendar month its '[)' range touches, so a range ending mid-month covers the rest of that month: its cover ends at the first UTC month start at or after its exclusive end (the end itself when it is one).
export function coverEndOf(untilIso: string): string {
  const day = untilIso.slice(0, 10)
  if (isMonthStart(day) && isUtcMidnight(untilIso)) return untilIso
  return `${monthStartOf(monthIndex(day) + 1)}T00:00:00.000000Z`
}

// why(invariant): the UTC calendar months a stretch [fromDay, untilDay) touches, each counted whole, however little of it the stretch covers.
export function monthsTouched(fromDay: string, untilDay: string): number {
  if (!(untilDay > fromDay)) return 0
  return monthIndex(shiftUtcDay(untilDay, -1)) - monthIndex(fromDay) + 1
}

export interface RenewalTerms {
  monthlyUsd: number
  totalUsd: number
  months: number
}

// why(invariant): a baseline budget is an amount a month, in force in full in every UTC calendar month it touches, so renewing keeps that amount a month and the total is that amount times the whole months the renewal touches, never prorated; one-off top-ups are not carried into it.
export function renewalTerms(monthlyUsd: number, renew: { fromDay: string; untilDay: string }): RenewalTerms | null {
  const months = monthsTouched(renew.fromDay, renew.untilDay)
  if (!(monthlyUsd > 0) || !(months > 0)) return null
  const monthly = Math.round(monthlyUsd * 100) / 100
  return { monthlyUsd: monthly, totalUsd: Math.round(monthly * months * 100) / 100, months }
}

// why(invariant): a project with no end date renews for as long again as its last budget, from the month start its cover ends at; whole calendar months renew as the same number of months, any other period as the same number of UTC days. A budget that lapsed long ago renews by as many whole periods as it takes to cover today, so one Renew closes the gap instead of filling one past period at a time.
export function renewalUntilDay(last: { fromDay: string; untilDay: string }, startDay: string, today: string): string | null {
  const days = utcDaysBetween(last.fromDay, last.untilDay)
  if (!(days > 0)) return null
  const months = isMonthStart(last.fromDay) && isMonthStart(last.untilDay) && isMonthStart(startDay) ? monthIndex(last.untilDay) - monthIndex(last.fromDay) : null
  let until = startDay
  do {
    until = months !== null ? monthStartOf(monthIndex(until) + months) : shiftUtcDay(until, days)
  } while (until <= today)
  return until
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// why(invariant): months are named in UTC from the period's first day and last included day, with the year only when the period crosses one.
export function monthsWords(from: string, lastDay: string): string {
  const name = (d: string, year: boolean): string => `${MONTHS[Number(d.slice(5, 7)) - 1]}${year ? ` ${d.slice(0, 4)}` : ''}`
  const crosses = from.slice(0, 4) !== lastDay.slice(0, 4)
  const a = name(from, crosses)
  const b = name(lastDay, crosses)
  return a === b ? a : `${a} to ${b}`
}

export function dayWords(day: string): string {
  return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`
}

export function budgetEndLine(projectName: string, lastBudgetDay: string): string {
  return `${projectName}'s budget ends on ${dayWords(lastBudgetDay)} and nothing follows it.`
}
