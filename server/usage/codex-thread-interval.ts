export const CODEX_MAX_INTERVAL_HOURS = 24
export const CODEX_LATE_ARRIVAL_HOURS = 24
const UTC_OBSERVATION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

export function codexPreviousObservation(
  previous: unknown,
  observedAt: string,
): string | undefined {
  if (typeof previous !== 'string' || !UTC_OBSERVATION.test(previous)) return
  const timestamp = Date.parse(previous)
  const elapsed = Date.parse(observedAt) - timestamp
  if (
    !Number.isFinite(elapsed) ||
    elapsed <= 0 ||
    elapsed > CODEX_MAX_INTERVAL_HOURS * 3_600_000 ||
    timestamp < 0
  )
    return
  const normalized = new Date(timestamp).toISOString()
  if (normalized.slice(0, 19) === previous.slice(0, 19)) return normalized
}
