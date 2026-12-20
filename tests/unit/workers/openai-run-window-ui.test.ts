import { describe, expect, it } from 'vitest'
import { openaiRunWindow } from '../../../app/utils/openai-run-window'

const today = '2026-12-17'

describe('OpenAI Run now date window', () => {
  it('uses the normal default with blank dates and ignores retained dates for other workers', () => {
    expect(openaiRunWindow('openai-workspace-sync', '', '', today)).toEqual({})
    expect(openaiRunWindow('identity-sync', '2026-12-09', '2026-12-15', today)).toEqual({})
  })

  it('accepts an inclusive closed UTC range of up to seven days', () => {
    expect(openaiRunWindow('openai-workspace-sync', '2026-12-10', '2026-12-16', today)).toEqual({
      body: { startDay: '2026-12-10', endDay: '2026-12-16' },
    })
  })

  it.each([
    ['2026-12-10', ''],
    ['2026-02-31', '2026-02-31'],
    ['2026-12-17', '2026-12-17'],
    ['2026-12-16', '2026-12-15'],
    ['2026-12-09', '2026-12-16'],
  ])('rejects incomplete, invalid, open, reversed or oversized ranges (%s to %s)', (startDay, endDay) => {
    expect(openaiRunWindow('openai-workspace-sync', startDay, endDay, today)).toHaveProperty('error')
  })
})
