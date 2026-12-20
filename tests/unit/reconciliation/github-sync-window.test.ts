import { describe, it, expect } from 'vitest'
import { githubSyncWindow } from '../../../server/workers/reconciliation-sync'

describe('githubSyncWindow: the settled pass (copilot-day-correction.md)', () => {
  it('the 06 UTC run pulls D-4 to today', () => {
    expect(githubSyncWindow(new Date('2026-12-14T06:00:00.000Z'))).toEqual({ startDate: '2026-12-10', endDate: '2026-12-14' })
    expect(githubSyncWindow(new Date('2026-12-14T06:59:59.999Z'))).toEqual({ startDate: '2026-12-10', endDate: '2026-12-14' })
  })

  it('every other run pulls yesterday and today', () => {
    expect(githubSyncWindow(new Date('2026-12-14T05:59:59.999Z'))).toEqual({ startDate: '2026-12-13', endDate: '2026-12-14' })
    expect(githubSyncWindow(new Date('2026-12-14T07:00:00.000Z'))).toEqual({ startDate: '2026-12-13', endDate: '2026-12-14' })
    expect(githubSyncWindow(new Date('2026-12-14T00:00:00.000Z'))).toEqual({ startDate: '2026-12-13', endDate: '2026-12-14' })
  })

  it('crosses a month and a year in UTC days', () => {
    expect(githubSyncWindow(new Date('2027-01-02T06:10:00.000Z'))).toEqual({ startDate: '2026-12-29', endDate: '2027-01-02' })
  })
})
