import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  TIER_BANDS,
  type ContextWindowExposure,
  type TierBand,
  type TierExposure,
  type TierExposureArm,
  type TierExposureBand,
  type TierExposureCell,
} from '../../../shared/reports/tier-exposure'
import { compareContextBands } from '../../../shared/reports/context-window'
import {
  KNOWN_EXPOSURE_PROVIDERS,
  exposureContextWindow,
  exposureKind,
  exposureNote,
  exposureUnit,
  isIndicativeProvider,
} from '../../../shared/usage/provider-capabilities'
import { tierExposure, type CodexSource } from '../../usage/spend'
import type { TierExposureRow } from '../../usage/spend/types'
import type { UsageWindow } from '../params'
import type { FinanceScope } from './scope'

export { codexSourceOf, type CodexSource } from '../../usage/spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface Acc {
  spendUsd: number
  consumption: number | null
}

function addConsumption(acc: Acc, value: number, counted: boolean): void {
  if (!counted) return
  acc.consumption = (acc.consumption ?? 0) + value
}

export async function fetchTierExposure(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
  codex?: CodexSource,
): Promise<TierExposure> {
  const read = await tierExposure(tx, { finance: scope, window, ...(codex ? { codex } : {}) })
  const built = buildTierExposure(read.rows, new Set(read.everWritten), read.window)
  return read.detail.detailFrom
    ? { ...built, detailFrom: read.detail.detailFrom, detailNote: read.detail.detailNote, detailRetired: read.detail.retired }
    : built
}

export function buildTierExposure(
  rows: readonly TierExposureRow[],
  everWritten: ReadonlySet<string>,
  window: { from: string; to: string },
): TierExposure {
  const providers = new Set<string>([...KNOWN_EXPOSURE_PROVIDERS, ...rows.map((r) => r.provider)])

  const arms: TierExposureArm[] = []
  for (const provider of providers) {
    const mine = rows.filter((r) => r.provider === provider)
    const indicative = isIndicativeProvider(provider)
    // why(invariant): a source that prices a model only on a billed day bands its money only where the window holds a row priced by model; a window of day totals alone is reported whole.
    const kind = exposureKind(provider, mine.some((r) => r.dims.model != null && r.usd !== 0))
    const unit = exposureUnit(provider)
    const contextGrain = exposureContextWindow(provider)
    let unbandedTokens = 0
    let dayGrainUsd = 0

    const periodTotals = new Map<TierBand, Acc>()
    const dayTotals = new Map<string, Map<TierBand, Acc>>()
    let unbandedSpendUsd = 0

    const ctxBands = new Map<string, { spendUsd: number; tokens: number | null }>()
    let ctxUnbandedSpendUsd = 0

    for (const r of mine) {
      const spend = r.usd
      const day = r.dims.day ?? ''
      // why(invariant): indicative usage is banded only where model AND price are both known; the mixed-model carrier and unpriced rows sit outside every tier.
      if (indicative && !r.measured) {
        unbandedSpendUsd += spend
        unbandedTokens += r.tokens + r.unpricedTokens
        continue
      }
      const band = (r.tier ?? 'no-model') as TierBand
      const banded = kind === 'cost-and-tokens' ? spend : 0
      if (kind === 'mix-only') unbandedSpendUsd += spend
      dayGrainUsd += r.gaps.filter((g) => g.reason === 'provider-day-grain').reduce((a, g) => a + g.usd, 0)

      const consumption = unit === 'interactions' ? r.interactions : r.tokens
      const counted = unit === 'interactions' ? r.interactionsMeasured : r.tokensMeasured

      if (kind === 'cost-and-tokens' && !indicative && contextGrain !== 'none') {
        if (r.contextWindow !== null && contextGrain === 'banded') {
          const ctx = ctxBands.get(r.contextWindow) ?? { spendUsd: 0, tokens: null }
          ctx.spendUsd += spend
          if (r.tokensMeasured) ctx.tokens = (ctx.tokens ?? 0) + r.tokens
          ctxBands.set(r.contextWindow, ctx)
        } else {
          ctxUnbandedSpendUsd += spend
        }
      }

      const period = periodTotals.get(band) ?? { spendUsd: 0, consumption: null }
      period.spendUsd += banded
      addConsumption(period, consumption, counted)
      periodTotals.set(band, period)

      let byBand = dayTotals.get(day)
      if (!byBand) {
        byBand = new Map<TierBand, Acc>()
        dayTotals.set(day, byBand)
      }
      const dayAcc = byBand.get(band) ?? { spendUsd: 0, consumption: null }
      dayAcc.spendUsd += banded
      addConsumption(dayAcc, consumption, counted)
      byBand.set(band, dayAcc)
    }

    const bandedSpendUsd = [...periodTotals.values()].reduce((a, b) => a + b.spendUsd, 0)
    let totalConsumption: number | null = null
    let consumptionCoveredSpendUsd = 0
    for (const acc of periodTotals.values()) {
      if (acc.consumption === null) continue
      totalConsumption = (totalConsumption ?? 0) + acc.consumption
      consumptionCoveredSpendUsd += acc.spendUsd
    }

    const bands: TierExposureBand[] = TIER_BANDS.map((band) => {
      const acc = periodTotals.get(band) ?? { spendUsd: 0, consumption: null }
      return {
        band,
        spendUsd: acc.spendUsd,
        consumption: acc.consumption,
        spendSharePct: bandedSpendUsd > 0 ? acc.spendUsd / bandedSpendUsd : null,
        consumptionSharePct:
          acc.consumption !== null && totalConsumption !== null && totalConsumption > 0
            ? acc.consumption / totalConsumption
            : null,
      }
    })

    const series: TierExposureCell[] = []
    for (const [day, byBand] of [...dayTotals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      for (const band of TIER_BANDS) {
        const acc = byBand.get(band)
        if (!acc || (acc.spendUsd === 0 && acc.consumption === null)) continue
        series.push({ day, band, spendUsd: acc.spendUsd, consumption: acc.consumption })
      }
    }

    let contextWindow: ContextWindowExposure | null = null
    if (kind === 'cost-and-tokens' && !indicative && contextGrain !== 'none') {
      const ctxBandedSpendUsd = [...ctxBands.values()].reduce((a, b) => a + b.spendUsd, 0)
      const ctxCountedTokens = [...ctxBands.values()].reduce<number | null>(
        (a, b) => (b.tokens === null ? a : (a ?? 0) + b.tokens),
        null,
      )
      contextWindow = {
        bands: [...ctxBands.entries()]
          .sort(([a], [b]) => compareContextBands(a, b))
          .map(([band, acc]) => ({
            band,
            spendUsd: acc.spendUsd,
            spendSharePct: ctxBandedSpendUsd > 0 ? acc.spendUsd / ctxBandedSpendUsd : null,
            tokens: acc.tokens,
            tokensSharePct:
              acc.tokens !== null && ctxCountedTokens !== null && ctxCountedTokens > 0
                ? acc.tokens / ctxCountedTokens
                : null,
          })),
        bandedSpendUsd: ctxBandedSpendUsd,
        unbandedSpendUsd: ctxUnbandedSpendUsd,
        unbandedReason: ctxUnbandedSpendUsd > 0 ? 'before-collection' : null,
      }
    }

    arms.push({
      provider,
      kind,
      availability: everWritten.has(provider) ? 'ok' : 'no-data-yet',
      unit,
      bandedSpendUsd,
      unbandedSpendUsd,
      unbandedNote: exposureNote(provider, { dayGrain: dayGrainUsd > 0, unplaced: indicative && (unbandedSpendUsd > 0 || unbandedTokens > 0) }),
      ...(indicative ? { basis: 'indicative' as const, unbandedTokens } : {}),
      totalConsumption,
      consumptionCoveredSpendUsd,
      bands,
      series,
      contextWindow,
    })
  }

  const rank = (p: string) => {
    const i = KNOWN_EXPOSURE_PROVIDERS.indexOf(p)
    return i === -1 ? KNOWN_EXPOSURE_PROVIDERS.length : i
  }
  arms.sort((a, b) => rank(a.provider) - rank(b.provider) || a.provider.localeCompare(b.provider))

  return { window, bandOrder: [...TIER_BANDS], providers: arms }
}
