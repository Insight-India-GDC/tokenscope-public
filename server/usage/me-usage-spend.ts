import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import type { ModelSpend } from '../../shared/schemas/usage'
import type { DaySpend, ModelDaySpend } from './consumption'
import type { RollupGate } from './rollup-gate'
import { spendDaily, spendModelMix, spendModelSeries, toCents, type SpendRow, type SpendWindow } from './spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const dollars = (cents: number): string => (cents / 100).toFixed(2)

export interface ModelMixWire {
  rows: Array<{ key: string; label: string; cost_usd: string; tokens: number; gap_reason: string | null }>
  total_usd: string
}

// why(invariant): a remainder's key is `__base:reason`, and a remainder worth $0 keeps its reason there, since the row's own gap list only holds money.
const reasonOfKey = (key: string): string | null => (key.startsWith('__') && key.includes(':') ? key.slice(key.indexOf(':') + 1) : null)

export async function meModelMix(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null,
  clock: ServerClock,
): Promise<ModelMixWire> {
  const { rows, totalUsd } = await spendModelMix(tx, { scope: { teammateId, gate }, window, clock })
  const cut = toCents(rows, (r) => r.key, totalUsd)
  return {
    rows: cut.map((r) => ({
      key: r.key,
      label: r.label,
      cost_usd: dollars(r.cents),
      tokens: r.tokens,
      gap_reason: r.dims.model ? null : reasonOfKey(r.key),
    })),
    total_usd: dollars(Math.round(totalUsd * 100)),
  }
}

// why(invariant): the chart reads a rolling window of the request's own clock: the last N UTC days up to and including today, which is still filling.
export function chartWindow(clock: ServerClock, days: number): SpendWindow {
  return { startIso: `${shiftUtcDay(clock.today, -(days - 1))}T00:00:00.000Z`, endIso: clock.now }
}

export interface MeChart {
  series: DaySpend[]
  seriesByModel: ModelDaySpend[]
  byModel: ModelSpend[]
  windowUsd: string
}

// why(invariant): the daily total, the by-model series and the window's model totals are cut from one set of cents, a day's models adding to that day and the days to the window, so the chart, the legend and the headline beside it cannot disagree.
export async function meChart(
  tx: Tx,
  teammateId: string,
  gate: RollupGate | null,
  clock: ServerClock,
  days: number,
): Promise<MeChart> {
  const query = { scope: { teammateId, gate }, window: chartWindow(clock, days), clock }
  const [daily, [models]] = await Promise.all([spendDaily(tx, query), spendModelSeries(tx, query)])
  const modelsByDay = new Map<string, SpendRow[]>()
  for (const r of models!.rows) {
    const day = r.dims.day!
    modelsByDay.set(day, [...(modelsByDay.get(day) ?? []), r])
  }
  const series: DaySpend[] = []
  const seriesByModel: ModelDaySpend[] = []
  const totals = new Map<string, { cents: number; tokens: number }>()
  let windowCents = 0
  for (const row of daily.rows) {
    const day = row.dims.day!
    const dayCents = Math.round(row.usd * 100)
    windowCents += dayCents
    series.push({ day, cost_usd: dollars(dayCents), tokens: row.tokens })
    for (const m of toCents(modelsByDay.get(day) ?? [], (r) => r.dims.model!, row.usd)) {
      if (m.cents === 0) continue
      const model = m.dims.model!
      seriesByModel.push({ day, model, cost_usd: dollars(m.cents) })
      const t = totals.get(model) ?? { cents: 0, tokens: 0 }
      totals.set(model, { cents: t.cents + m.cents, tokens: t.tokens + m.tokens })
    }
  }
  const byModel = [...totals]
    .sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0]))
    .map(([model, t]) => ({ model, tokens: t.tokens, cost_usd: dollars(t.cents) }))
  return { series, seriesByModel, byModel, windowUsd: dollars(windowCents) }
}
