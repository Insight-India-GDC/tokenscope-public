import { isRealUtcDay } from '#shared/schemas/activity'

export const OPENAI_WORKSPACE_WORKER = 'openai-workspace-sync'
const DAY_MS = 86_400_000

export function openaiRunWindow(
  worker: string,
  startDay: string,
  endDay: string,
  today: string,
): { body?: { startDay: string; endDay: string }; error?: string } {
  if (worker !== OPENAI_WORKSPACE_WORKER || (!startDay && !endDay)) return {}
  if (!startDay || !endDay) return { error: 'Enter both dates or leave both blank.' }
  if (!isRealUtcDay(startDay) || !isRealUtcDay(endDay)) return { error: 'Enter valid UTC dates.' }
  if (endDay >= today) return { error: 'Choose closed UTC days before today.' }
  if (endDay < startDay) return { error: 'The end date must be on or after the start date.' }
  if (Date.parse(endDay) - Date.parse(startDay) >= 7 * DAY_MS) {
    return { error: 'Choose a range of up to seven closed UTC days.' }
  }
  return { body: { startDay, endDay } }
}
