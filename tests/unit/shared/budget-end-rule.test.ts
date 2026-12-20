import { describe, it, expect } from 'vitest'
import {
  BUDGET_END_WARN_DAYS,
  budgetEndLine,
  budgetEndsWithNothingAfter,
  coverEndOf,
  dayWords,
  monthsTouched,
  monthsWords,
  renewalTerms,
  renewalUntilDay,
  utcDaysBetween,
  type BudgetEndFacts,
} from '../../../shared/projects/budget-end'

const base: BudgetEndFacts = {
  today: '2026-12-17',
  lastBudgetDay: '2026-12-31',
  openEnded: false,
  projectLastDay: '2027-03-31',
  projectEnded: false,
  acknowledgedDay: null,
}

describe('when a budget ending with nothing after it is raised', () => {
  it('raises on the 14th day before the last budget day, not on the 15th', () => {
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-17' })).toEqual({ lastBudgetDay: '2026-12-31', projectLastDay: '2027-03-31', daysLeft: 14 })
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-16' })).toBeNull()
    expect(BUDGET_END_WARN_DAYS).toBe(14)
  })

  it('keeps raising on the last budget day and after it while the project carries on', () => {
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-31' })?.daysLeft).toBe(0)
    expect(budgetEndsWithNothingAfter({ ...base, today: '2027-01-05' })?.daysLeft).toBe(-5)
  })

  it('counts days across a month and a year boundary in UTC days', () => {
    expect(utcDaysBetween('2026-12-17', '2027-01-01')).toBe(15)
    expect(utcDaysBetween('2028-02-28', '2028-03-01')).toBe(2)
  })

  it('an open-ended budget never raises it', () => {
    expect(budgetEndsWithNothingAfter({ ...base, openEnded: true })).toBeNull()
  })

  it('a project with no budget at all is not this alert', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: null })).toBeNull()
  })

  it('does not raise when the project ends on or before the last budget day', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-31' })).toBeNull()
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-20' })).toBeNull()
  })

  it('a project with no end date carries on past its last budget day, so it raises it with no project end', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: null })).toEqual({ lastBudgetDay: '2026-12-31', projectLastDay: null, daysLeft: 14 })
  })

  it('does not raise for a project that has ended', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectEnded: true })).toBeNull()
  })
})

describe('a project with no end date', () => {
  const open: BudgetEndFacts = { ...base, projectLastDay: null }

  it('raises inside the 14 day window and on and after the last budget day, not on the 15th day before', () => {
    expect(budgetEndsWithNothingAfter({ ...open, today: '2026-12-18' })?.daysLeft).toBe(13)
    expect(budgetEndsWithNothingAfter({ ...open, today: '2027-01-02' })?.daysLeft).toBe(-2)
    expect(budgetEndsWithNothingAfter({ ...open, today: '2026-12-16' })).toBeNull()
  })

  it('an open-ended budget never raises it', () => {
    expect(budgetEndsWithNothingAfter({ ...open, openEnded: true })).toBeNull()
  })

  it('a later budget moves the last budget day out of the window and clears it', () => {
    expect(budgetEndsWithNothingAfter({ ...open, lastBudgetDay: '2027-01-31' })).toBeNull()
  })

  it('clears when the manager says it is meant to end', () => {
    expect(budgetEndsWithNothingAfter({ ...open, acknowledgedDay: '2026-12-31' })).toBeNull()
  })

  it('a project that is no longer active is not warned about', () => {
    expect(budgetEndsWithNothingAfter({ ...open, projectEnded: true })).toBeNull()
  })

  it('a project with no budget at all is not this alert', () => {
    expect(budgetEndsWithNothingAfter({ ...open, lastBudgetDay: null })).toBeNull()
  })
})

describe('when it clears', () => {
  it('clears when the manager said this budget end is meant to end', () => {
    expect(budgetEndsWithNothingAfter({ ...base, acknowledgedDay: '2026-12-31' })).toBeNull()
  })

  it('a budget that ends later is a new end, so an old answer does not hide it', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: '2027-01-31', today: '2027-01-20', acknowledgedDay: '2026-12-31' })).not.toBeNull()
  })

  it('clears when a later budget is added (the last budget day moves out of the window)', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: '2027-03-31' })).toBeNull()
  })

  it('clears when the end date moves up to the last budget day', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-31' })).toBeNull()
  })
})

describe('the renewal period', () => {
  it('counts every UTC calendar month the stretch touches as a whole month', () => {
    expect(monthsTouched('2027-01-01', '2027-02-01')).toBe(1)
    expect(monthsTouched('2027-01-01', '2027-04-01')).toBe(3)
    expect(monthsTouched('2027-02-01', '2027-02-15')).toBe(1)
    expect(monthsTouched('2026-12-16', '2027-01-16')).toBe(2)
    expect(monthsTouched('2027-01-10', '2027-01-10')).toBe(0)
  })

  it('a budget is an amount a month: renewing keeps it a month and totals it over the whole months touched, never prorated', () => {
    expect(renewalTerms(2000, { fromDay: '2027-01-01', untilDay: '2027-04-01' })).toEqual({ monthlyUsd: 2000, totalUsd: 6000, months: 3 })
    expect(renewalTerms(1000, { fromDay: '2026-12-31', untilDay: '2027-01-30' })).toEqual({ monthlyUsd: 1000, totalUsd: 2000, months: 2 })
    expect(renewalTerms(1000, { fromDay: '2027-01-01', untilDay: '2027-07-18' })).toEqual({ monthlyUsd: 1000, totalUsd: 7000, months: 7 })
  })

  it('a budget covers the rest of the month its end falls in: its cover ends at the next UTC month start, or at its end when that is one', () => {
    expect(coverEndOf('2026-12-31T00:00:00.000000Z')).toBe('2027-01-01T00:00:00.000000Z')
    expect(coverEndOf('2026-12-16T12:30:00.000000Z')).toBe('2027-01-01T00:00:00.000000Z')
    expect(coverEndOf('2027-01-01T00:00:00.000000Z')).toBe('2027-01-01T00:00:00.000000Z')
    expect(coverEndOf('2027-01-01T00:00:00Z')).toBe('2027-01-01T00:00:00Z')
    expect(coverEndOf('2027-01-01T00:00:00.000001Z')).toBe('2027-02-01T00:00:00.000000Z')
    expect(coverEndOf('2027-12-05T00:00:00.000000Z')).toBe('2028-01-01T00:00:00.000000Z')
  })

  it('has no terms for an empty period or no amount', () => {
    expect(renewalTerms(100, { fromDay: '2027-01-01', untilDay: '2027-01-01' })).toBeNull()
    expect(renewalTerms(0, { fromDay: '2027-01-01', untilDay: '2027-02-01' })).toBeNull()
  })

  it('with no project end, renews whole calendar months for the same number of months from the day the last budget ends', () => {
    expect(renewalUntilDay({ fromDay: '2026-12-01', untilDay: '2027-01-01' }, '2027-01-01', '2027-01-01')).toBe('2027-02-01')
    expect(renewalUntilDay({ fromDay: '2026-11-01', untilDay: '2026-12-01' }, '2026-12-01', '2026-12-01')).toBe('2027-01-01')
    expect(renewalUntilDay({ fromDay: '2026-10-01', untilDay: '2027-01-01' }, '2027-01-01', '2027-01-01')).toBe('2027-04-01')
    expect(renewalUntilDay({ fromDay: '2026-01-01', untilDay: '2027-01-01' }, '2027-01-01', '2027-01-01')).toBe('2028-01-01')
  })

  it('with no project end, renews any other period for the same number of UTC days', () => {
    expect(renewalUntilDay({ fromDay: '2026-12-01', untilDay: '2026-12-31' }, '2026-12-31', '2026-12-31')).toBe('2027-01-30')
    expect(renewalUntilDay({ fromDay: '2026-12-15', untilDay: '2027-01-15' }, '2027-01-15', '2027-01-15')).toBe('2027-02-15')
    expect(renewalUntilDay({ fromDay: '2026-12-01', untilDay: '2027-01-01' }, '2027-01-20', '2027-01-20')).toBe('2027-02-20')
  })

  it('with no project end, has no renewal for an empty last period', () => {
    expect(renewalUntilDay({ fromDay: '2027-01-01', untilDay: '2027-01-01' }, '2027-01-01', '2027-01-01')).toBeNull()
  })

  it('with no project end, renews a lapsed budget by whole periods until the renewal covers today', () => {
    expect(renewalUntilDay({ fromDay: '2026-01-01', untilDay: '2026-04-01' }, '2026-04-01', '2026-12-18')).toBe('2027-01-01')
    expect(renewalUntilDay({ fromDay: '2026-01-10', untilDay: '2026-01-20' }, '2026-01-20', '2026-02-05')).toBe('2026-02-09')
  })

  it('names its months in UTC, with the year only when it crosses one', () => {
    expect(monthsWords('2027-01-01', '2027-03-31')).toBe('Jan to Mar')
    expect(monthsWords('2027-01-01', '2027-01-31')).toBe('Jan')
    expect(monthsWords('2026-11-16', '2027-02-28')).toBe('Nov 2026 to Feb 2027')
    expect(monthsWords('2026-12-01', '2026-12-31')).toBe('Dec')
  })
})

describe('the words', () => {
  it('writes the day in UTC words and the line the Inbox shows', () => {
    expect(dayWords('2026-12-31')).toBe('31 Dec 2026')
    expect(dayWords('2027-01-05')).toBe('5 Jan 2027')
    expect(budgetEndLine('Harbour Portal', '2026-12-31')).toBe("Harbour Portal's budget ends on 31 Dec 2026 and nothing follows it.")
  })
})
