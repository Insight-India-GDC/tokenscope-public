import { sql } from 'drizzle-orm'
import { modelDriverKey, modelDriverLabel } from '../../../shared/reports/model-attribution'
import { byUsdDesc, foldGroups, isPartialDay, readFloor, readGroups, resolveSource, type RawGroup, type SpendTx } from './core'
import type { SpendQuery, SpendResult, SpendWindow } from './types'

const DAY = sql`(u.ts_event AT TIME ZONE 'UTC')::date::text`
const midnight = (iso: string): boolean => /T00:00:00(\.0+)?Z$/.test(iso)
const dayOf = (iso: string): string => iso.slice(0, 10)

export async function spendModelMix(tx: SpendTx, q: SpendQuery): Promise<SpendResult & { totalUsd: number }> {
  const [raw, floor] = await Promise.all([readGroups(tx, q, {}, 'model'), readFloor(tx, q.window, q.archivedThrough)])
  const rows = foldGroups(raw, (g) => ({
    key: modelDriverKey(g.model, g.provenance, g.reason),
    label: g.modelLabel ?? modelDriverLabel(g.model, g.provenance, g.reason),
    dims: { model: g.model },
  })).sort(byUsdDesc)
  return { rows, floor, totalUsd: rows.reduce((a, r) => a + r.usd, 0) }
}

const TAGGED = sql`bool_or(u.basis IN ('own-tag', 'before-basis'))`
const taggedDaysOf = (raw: readonly RawGroup[]): Set<string> =>
  new Set(raw.filter((g) => g.agg.tagged === 'true').map((g) => g.dims.day!))

async function seriesOver(tx: SpendTx, q: SpendQuery, withTagged = false): Promise<SpendResult & { taggedDays: Set<string> }> {
  const [raw, floor] = await Promise.all([
    readGroups(tx, q, { day: DAY }, 'model', sql`TRUE`, withTagged ? { tagged: TAGGED } : {}),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const rows = foldGroups(raw, (g) => {
    const label = g.modelLabel ?? modelDriverLabel(g.model, g.provenance, g.reason)
    return { key: `${g.dims.day}\u0000${label}`, label, dims: { day: g.dims.day, model: label } }
  })
  for (const r of rows) if (isPartialDay(r.dims.day ?? '', q.clock)) r.partial = true
  rows.sort((a, b) => (a.dims.day ?? '').localeCompare(b.dims.day ?? '') || a.label.localeCompare(b.label))
  return { rows, floor, taggedDays: taggedDaysOf(raw) }
}

export async function spendModelSeries(
  tx: SpendTx,
  q: SpendQuery,
  cuts: readonly SpendWindow[] = [q.window],
): Promise<SpendResult[]> {
  if (cuts.length === 1 && cuts[0] === q.window) return [await seriesOver(tx, q)]
  if (!cuts.every((w) => midnight(w.startIso) && midnight(w.endIso))) {
    return Promise.all(cuts.map((w) => seriesOver(tx, { ...q, window: w })))
  }
  const start = cuts.map((w) => w.startIso).sort()[0]!
  const end = cuts.map((w) => w.endIso).sort().at(-1)!
  const all = await seriesOver(tx, { ...q, window: { startIso: start, endIso: end } })
  return cuts.map((w) => ({
    floor: all.floor,
    rows: all.rows.filter((r) => (r.dims.day ?? '') >= dayOf(w.startIso) && (r.dims.day ?? '') < dayOf(w.endIso)),
  }))
}

// why(invariant): the UTC days on which a project carries usage somebody TAGGED to it (own-tag, or before-basis): a day that only an assignment or a default placed is not a day the telemetry summary could hold, so it must not count as one it is missing.
export async function spendTaggedDays(tx: SpendTx, q: SpendQuery): Promise<Set<string>> {
  const src = resolveSource(q.scope, q.window)
  const rows = await tx.execute<{ day: string }>(sql`
    SELECT DISTINCT ${DAY} AS day FROM ${src.rows} u WHERE ${src.where} AND u.basis IN ('own-tag', 'before-basis')`)
  return new Set([...rows].map((r) => r.day))
}

const dayRange = (a: SpendWindow, b: SpendWindow): SpendWindow => ({
  startIso: dayOf(a.startIso) <= dayOf(b.startIso) ? a.startIso : b.startIso,
  endIso: dayOf(a.endIso) >= dayOf(b.endIso) ? a.endIso : b.endIso,
})

// why(perf): on the rollup source the series over two windows and the tagged days over `b` read the same rows, `basis` included, so one scan answers both. That source splits members by the read's start day, so the scan starts where `b` does and answers `a` only when `b` starts first; the live source or a window cut inside a day reads the parts apart.
export async function spendModelSeriesWithTaggedDays(
  tx: SpendTx,
  q: SpendQuery,
  a: SpendWindow,
  b: SpendWindow,
): Promise<{ series: [SpendResult, SpendResult]; taggedDays: Set<string> }> {
  const whole = [a.startIso, a.endIso, b.startIso, b.endIso].every(midnight)
  if (q.scope.read?.assigned !== 'rollup' || dayOf(b.startIso) > dayOf(a.startIso) || !whole) {
    const [pair, taggedDays] = await Promise.all([
      spendModelSeries(tx, q, [a, b]),
      spendTaggedDays(tx, { ...q, window: b }),
    ])
    return { series: [pair[0]!, pair[1]!], taggedDays }
  }
  const span: SpendWindow = { startIso: b.startIso, endIso: dayRange(a, b).endIso }
  const scan = await seriesOver(tx, { ...q, window: span }, true)
  const cut = (w: SpendWindow): SpendResult => ({
    floor: scan.floor,
    rows: scan.rows.filter((r) => (r.dims.day ?? '') >= dayOf(w.startIso) && (r.dims.day ?? '') < dayOf(w.endIso)),
  })
  return {
    series: [cut(a), cut(b)],
    taggedDays: new Set([...scan.taggedDays].filter((d) => d >= dayOf(b.startIso) && d < dayOf(b.endIso))),
  }
}
