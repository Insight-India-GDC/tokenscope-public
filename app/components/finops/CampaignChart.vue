<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  CAMPAIGN_BASELINE_DAYS,
  MEASURE_LABELS,
  type CampaignAnnotation,
  type CampaignClock,
  type CampaignMeasure,
  type CampaignResult,
} from '#shared/finops/campaigns'
import ChartsViewSwitch from '../charts/ViewSwitch.vue'
import { formatDay, formatDayShort } from '../../utils/finops-format'
import { MEASURE_SHORT, formatMeasure } from '../../utils/finops-campaign'
import {
  daysBetween,
  lastKnown,
  polylineRuns,
  separateLabels,
  settledPoints,
  truncate,
  valueScale,
} from '../../utils/finops-campaign-chart'

const props = defineProps<{ result: CampaignResult; annotations: CampaignAnnotation[]; clock: CampaignClock }>()

const VW = 950
const VH = 440
const L = 52
const R = 930
const T = 60
const B = 402
const REST_STROKE = '#8a7e76'

const view = ref<'chart' | 'table'>('chart')
const picked = ref<'primary' | 'second'>('primary')
const series = computed(() => (picked.value === 'second' && props.result.series.second) || props.result.series.primary)
const measure = computed<CampaignMeasure>(() => series.value.measure)
const measures = computed(() => [
  { key: 'primary' as const, measure: props.result.series.primary.measure },
  ...(props.result.series.second ? [{ key: 'second' as const, measure: props.result.series.second.measure }] : []),
])
const baselineValues = computed(() => (picked.value === 'second' ? props.result.baseline.second : null) ?? props.result.baseline.primary)

const through = computed(() => (props.result.computedThrough < props.clock.settledThrough ? props.result.computedThrough : props.clock.settledThrough))
const points = computed(() => settledPoints(series.value.points, through.value))
const audience = computed(() => props.result.audience.name)
const reference = computed(() => props.result.reference)
const w = computed(() => props.result.windows)
const span = computed(() => Math.max(1, daysBetween(w.value.chart.from, w.value.chart.to)))
const x = (day: string) => L + (daysBetween(w.value.chart.from, day) / span.value) * (R - L)
const scale = computed(() => valueScale(measure.value, points.value.flatMap((p) => [p.audience, reference.value ? p.rest : null])))
const y = (v: number) => B - ((v - scale.value.min) / Math.max(1e-9, scale.value.max - scale.value.min)) * (B - T)

const audienceRuns = computed(() => polylineRuns(points.value, 'audience', x, y))
const restRuns = computed(() => (reference.value ? polylineRuns(points.value, 'rest', x, y) : []))
const lastAudience = computed(() => lastKnown(points.value, 'audience'))
const lastRest = computed(() => (reference.value ? lastKnown(points.value, 'rest') : null))

const endLabels = computed(() => {
  const a = lastAudience.value
  const r = lastRest.value
  const ay = a ? y(a.value) + 5 : 0
  const ry = r ? y(r.value) + 5 : 0
  const [sa, sr] = a && r ? separateLabels(ay, ry, 40) : [ay, ry]
  const lastDay = a?.day ?? r?.day ?? null
  const flip = lastDay ? x(lastDay) > R - 300 : false
  return { audienceY: sa, restY: sr, flip, lastDay }
})
const labelX = (day: string) => (endLabels.value.flip ? x(day) - 10 : x(day) + 10)
const labelAnchor = computed(() => (endLabels.value.flip ? 'end' : 'start'))
const lastDayLabel = computed(() => {
  const d = endLabels.value.lastDay
  if (!d) return ''
  const n = daysBetween(w.value.start, d)
  const when = d === props.clock.settledThrough ? 'Today' : formatDayShort(d)
  return n >= 0 ? `${when}, day ${n}` : when
})

const inChart = (day: string) => day >= w.value.chart.from && day <= w.value.chart.to
const shownAnnotations = computed(() =>
  props.annotations.filter((a) => inChart(a.day)).sort((p, q) => (p.day < q.day ? -1 : p.day > q.day ? 1 : 0)),
)
const xTicks = computed(() => {
  const days = [w.value.chart.from, w.value.start, ...w.value.checkpoints.map((c) => c.date)]
  return days.map((d, i) => ({ day: d, anchor: i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle' }))
})

const summary = computed(() => {
  const m = MEASURE_LABELS[measure.value]
  const parts = [`${m}, daily on settled days, from ${formatDay(w.value.chart.from)}. Campaign starts ${formatDay(w.value.start)}.`]
  const a = lastAudience.value
  parts.push(
    a
      ? `${audience.value}: ${formatMeasure(measure.value, baselineValues.value.audience)} in the baseline, ${formatMeasure(measure.value, a.value)} on ${formatDay(a.day)}.`
      : `${audience.value}: no settled days yet.`,
  )
  const r = lastRest.value
  if (reference.value && r)
    parts.push(`${reference.value.name}, for reference: ${formatMeasure(measure.value, baselineValues.value.rest)} in the baseline, ${formatMeasure(measure.value, r.value)} on ${formatDay(r.day)}.`)
  if (shownAnnotations.value.length) parts.push(`Notes on the chart: ${shownAnnotations.value.map((n) => `${n.title} on ${formatDay(n.day)}`).join('; ')}.`)
  parts.push('Switch to the table for every day.')
  return parts.join(' ')
})

const markerByDay = computed(() => {
  const m = new Map<string, string[]>()
  const add = (day: string, text: string) => m.set(day, [...(m.get(day) ?? []), text])
  add(w.value.baseline.from, 'Baseline starts')
  add(w.value.start, 'Campaign starts')
  for (const c of w.value.checkpoints) add(c.date, `Day ${c.day}`)
  for (const n of shownAnnotations.value) add(n.day, n.title)
  return m
})
</script>

<template>
  <UiCard class="!px-4 !pt-3 !pb-2" data-testid="campaign-chart">
    <div class="flex flex-wrap items-center justify-between gap-3 mb-1">
      <h2 class="text-base font-bold text-carbon m-0">
        {{ MEASURE_LABELS[measure] }}<small class="ml-2 text-sm font-medium text-carbon-2">daily, settled days</small>
      </h2>
      <div class="flex items-center gap-3">
        <div v-if="measures.length > 1" class="bg-calm-2 rounded-[10px] p-[3px] flex font-semibold text-sm print:hidden" role="group" aria-label="Measure on the chart">
          <button
            v-for="o in measures"
            :key="o.key"
            type="button"
            class="rounded-lg px-3 py-1 focus-visible:outline-2 focus-visible:outline-brand-harmony"
            :class="picked === o.key ? 'bg-white text-carbon' : 'text-carbon-2 hover:text-carbon'"
            :aria-pressed="picked === o.key"
            :data-testid="`campaign-measure-${o.measure}`"
            @click="picked = o.key"
          >{{ MEASURE_SHORT[o.measure] }}</button>
        </div>
        <ChartsViewSwitch v-model="view" :label="`Show ${MEASURE_LABELS[measure].toLowerCase()} as`" />
      </div>
    </div>

    <svg
      :viewBox="`0 0 ${VW} ${VH}`"
      class="w-full h-auto block text-[14px]"
      :class="view === 'table' ? 'hidden print:block' : ''"
      role="img"
      :aria-label="summary"
      data-testid="campaign-chart-svg"
    >
      <rect :x="x(w.baseline.from)" :y="T" :width="Math.max(0, x(w.start) - x(w.baseline.from))" :height="B - T" class="fill-brand-harmony-sheer" />
      <text :x="x(w.baseline.from) + 8" :y="B - 10" class="fill-brand-harmony font-semibold">Baseline, {{ CAMPAIGN_BASELINE_DAYS / 7 }} weeks before the start</text>

      <g aria-hidden="true">
        <template v-for="t in scale.ticks" :key="t">
          <line :x1="L" :x2="R" :y1="y(t)" :y2="y(t)" stroke="#ececec" />
          <text :x="L - 8" :y="y(t) + 5" text-anchor="end" class="fill-carbon-3">{{ formatMeasure(measure, t) }}</text>
        </template>
        <text v-for="t in xTicks" :key="t.day" :x="x(t.day)" :y="B + 20" :text-anchor="t.anchor" class="fill-carbon-3">{{ formatDayShort(t.day) }}</text>
      </g>

      <line :x1="x(w.start)" :x2="x(w.start)" y1="24" :y2="B" class="stroke-brand-harmony" stroke-width="2" />
      <text :x="x(w.start) - 4" y="18" class="fill-brand-harmony font-bold">Campaign starts</text>

      <g v-for="(n, i) in shownAnnotations" :key="n.id" data-testid="campaign-chart-note">
        <line :x1="x(n.day)" :x2="x(n.day)" y1="46" :y2="B" class="stroke-rag-amber" stroke-width="1.5" stroke-dasharray="2 4" />
        <text :x="x(n.day) - 7" :y="B - 30 - i * 40" text-anchor="end" class="fill-rag-amber font-semibold">
          <title>{{ n.title }}, {{ formatDay(n.day) }}</title>{{ truncate(n.title, 24) }}
        </text>
        <text :x="x(n.day) - 7" :y="B - 12 - i * 40" text-anchor="end" class="fill-rag-amber font-semibold">{{ formatDayShort(n.day) }}</text>
      </g>

      <g v-for="c in w.checkpoints" :key="c.day">
        <line
          :x1="x(c.date)"
          :x2="x(c.date)"
          y1="24"
          :y2="B"
          :stroke="c.reached ? '#3e332d' : REST_STROKE"
          stroke-width="1.5"
          :stroke-dasharray="c.reached ? undefined : '6 5'"
        />
        <text
          :x="c.day === w.checkpoints[0]!.day ? x(c.date) - 4 : x(c.date)"
          y="18"
          :text-anchor="c.day === w.checkpoints[0]!.day ? 'start' : 'end'"
          class="font-bold"
          :class="c.reached ? 'fill-carbon' : 'fill-carbon-3'"
        >Day {{ c.day }}{{ c.reached ? '' : ', ahead' }}</text>
      </g>

      <polyline v-for="(r, i) in restRuns" :key="`rest-${i}`" :points="r" fill="none" :stroke="REST_STROKE" stroke-width="2.6" stroke-linejoin="round" data-testid="campaign-chart-rest" />
      <polyline v-for="(r, i) in audienceRuns" :key="`aud-${i}`" :points="r" fill="none" class="stroke-brand-harmony" stroke-width="2.6" stroke-linejoin="round" data-testid="campaign-chart-audience" />

      <template v-if="lastAudience">
        <circle :cx="x(lastAudience.day)" :cy="y(lastAudience.value)" r="4.5" class="fill-brand-harmony" />
        <text :x="labelX(lastAudience.day)" :y="endLabels.audienceY" :text-anchor="labelAnchor" class="fill-brand-harmony font-bold">
          {{ audience }} {{ formatMeasure(measure, lastAudience.value) }}
        </text>
        <text :x="labelX(lastAudience.day)" :y="endLabels.audienceY + 19" :text-anchor="labelAnchor" class="fill-carbon-3" data-testid="campaign-chart-last-day">{{ lastDayLabel }}</text>
      </template>
      <template v-if="lastRest && reference">
        <circle :cx="x(lastRest.day)" :cy="y(lastRest.value)" r="4.5" :fill="REST_STROKE" />
        <text
          :x="labelX(lastRest.day)"
          :y="endLabels.restY"
          :text-anchor="labelAnchor"
          class="fill-carbon-2 font-bold"
          stroke="#fff"
          stroke-width="5"
          paint-order="stroke"
        >{{ reference.name }}, for reference {{ formatMeasure(measure, lastRest.value) }}</text>
      </template>
      <text v-if="!points.length" :x="(L + R) / 2" :y="(T + B) / 2" text-anchor="middle" class="fill-carbon-2" data-testid="campaign-chart-no-days">
        No settled days in the chart yet.
      </text>
    </svg>

    <div v-if="view === 'table'" class="overflow-auto max-h-96 print:hidden" tabindex="0" :aria-label="`${MEASURE_LABELS[measure]}, every settled day`" data-testid="campaign-chart-table">
      <table class="w-full text-[12px]">
        <caption class="sr-only">{{ MEASURE_LABELS[measure] }}, every settled day (UTC)</caption>
        <thead class="sticky top-0 bg-white">
          <tr class="border-b border-calm-2 text-carbon-3">
            <th scope="col" class="text-left font-bold px-2 py-1.5">Day (UTC)</th>
            <th scope="col" class="text-right font-bold px-2 py-1.5">{{ audience }}</th>
            <th v-if="reference" scope="col" class="text-right font-bold px-2 py-1.5">{{ reference.name }}, for reference</th>
            <th scope="col" class="text-left font-bold px-2 py-1.5">On the chart</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <tr v-for="p in points" :key="p.day">
            <th scope="row" class="text-left font-normal px-2 py-1 tabular-nums whitespace-nowrap">{{ formatDay(p.day) }}</th>
            <td class="text-right px-2 py-1 tabular-nums">{{ formatMeasure(measure, p.audience) }}</td>
            <td v-if="reference" class="text-right px-2 py-1 tabular-nums">{{ formatMeasure(measure, p.rest) }}</td>
            <td class="px-2 py-1 text-carbon-2">{{ (markerByDay.get(p.day) ?? []).join('; ') }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!points.length" class="text-sm text-carbon-2 px-2 py-3 m-0">No settled days in the chart yet.</p>
    </div>
  </UiCard>
</template>
