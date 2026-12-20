<script setup lang="ts">
import { computed, ref } from 'vue'
import { dateTimeFormat } from '#shared/format/date-time-format'
import {
  budgetLineBasisLabel,
  type BudgetSpendLine,
  type BudgetSpendLinesResponse,
} from '#shared/usage/budget-spend-lines'
import { fmtUsd } from '../../composables/useFormat'

const props = defineProps<{
  base: string
  windowQuery: Record<string, string | number | undefined>
  viewer: 'manager' | 'self'
}>()
const activity = defineModel<string | null>('activity', { default: null })

const person = ref<string>('')
const tool = ref<string>('')

const { data, error, status, refresh } = useFetch<BudgetSpendLinesResponse>(() => `${props.base}/spend-lines`, {
  query: computed(() => ({
    month: props.windowQuery.month,
    from: props.windowQuery.from,
    to: props.windowQuery.to,
  })),
  lazy: true,
  server: false,
})

const NO_ACTIVITY = 'No activity'
const lines = computed(() => data.value?.lines ?? [])
const people = computed(() => {
  const m = new Map<string, string>()
  for (const l of lines.value) if (l.teammate_id) m.set(l.teammate_id, l.display_name ?? l.teammate_id)
  return [...m].sort((a, b) => a[1].localeCompare(b[1], 'en'))
})
const tools = computed(() => {
  const m = new Map<string, string>()
  for (const l of lines.value) m.set(l.tool, l.tool_label)
  return [...m].sort((a, b) => a[1].localeCompare(b[1], 'en'))
})
const activities = computed(() => {
  const s = new Set<string>()
  for (const l of lines.value) for (const a of l.activities) s.add(a.activity ?? NO_ACTIVITY)
  return [...s].sort()
})

const shown = computed(() =>
  lines.value.filter(
    (l) =>
      (!person.value || l.teammate_id === person.value) &&
      (!tool.value || l.tool === tool.value) &&
      (!activity.value || l.activities.some((a) => (a.activity ?? NO_ACTIVITY) === activity.value)),
  ),
)
// why(invariant): the route decides whose lines it served (a project's manager sees everyone on the member route), so the page follows the answer, not its own guess
const view = computed<'manager' | 'self'>(() => data.value?.viewer ?? props.viewer)
const filtered = computed(() => Boolean(person.value || tool.value || activity.value))
const costOf = (l: BudgetSpendLine): number =>
  activity.value
    ? l.activities.filter((a) => (a.activity ?? NO_ACTIVITY) === activity.value).reduce((s, a) => s + Number(a.cost_usd), 0)
    : Number(l.cost_usd)
const shownUsd = computed(() => shown.value.reduce((s, l) => s + costOf(l), 0))
const instant = (iso: string): string => dateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
const dayOf = (d: string): string => dateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`))
const whenOf = (l: BudgetSpendLine): string =>
  l.kind === 'source-day' && l.day
    ? dayOf(l.day)
    : l.first_at && l.last_at
      ? l.first_at === l.last_at
        ? instant(l.first_at)
        : `${instant(l.first_at)} to ${instant(l.last_at)}`
      : ''
const basisText = (l: BudgetSpendLine): string => l.how || budgetLineBasisLabel(l.bases[0]?.basis ?? 'other', view.value)
const resumed = (l: BudgetSpendLine): boolean => Number(l.lifetime_cost_usd) - Number(l.cost_usd) >= 0.005

function reset() {
  person.value = ''
  tool.value = ''
  activity.value = null
}
</script>

<template>
  <UiCard data-testid="spend-lines">
    <UiEyebrow>What makes up this spend</UiEyebrow>
    <p class="text-[12px] text-carbon-2 mt-1">
      <template v-if="view === 'manager'">Every session and every provider-billed day behind this budget's spend in this window, for the people you can see. Use it to find work that sits on the wrong budget and ask the person to move it.</template>
      <template v-else>Your sessions and provider-billed days on this budget in this window. Anything here that belongs elsewhere can be moved from your sessions.</template>
    </p>

    <p v-if="error" class="text-sm text-carbon mt-3" data-testid="spend-lines-error">
      Couldn't load this list.
      <button type="button" class="underline" @click="refresh()">Try again</button>
    </p>
    <p v-else-if="(status === 'idle' || status === 'pending') && !data" class="text-sm text-carbon-3 mt-3">Loading…</p>
    <UiEmptyState v-else-if="lines.length === 0" headline="Nothing on this budget in this window" sub="No sessions or provider-billed days are placed here." />
    <template v-else>
      <div class="flex flex-wrap items-end gap-3 mt-3 text-[12px]" data-testid="spend-lines-filters">
        <label v-if="view === 'manager'" class="flex flex-col gap-0.5">Person
          <select v-model="person" class="border border-calm-2 rounded px-1.5 py-1 bg-white" data-testid="spend-lines-person">
            <option value="">Everyone</option>
            <option v-for="[id, name] in people" :key="id" :value="id">{{ name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-0.5">Tool or source
          <select v-model="tool" class="border border-calm-2 rounded px-1.5 py-1 bg-white" data-testid="spend-lines-tool">
            <option value="">All</option>
            <option v-for="[id, name] in tools" :key="id" :value="id">{{ name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-0.5">Activity
          <select v-model="activity" class="border border-calm-2 rounded px-1.5 py-1 bg-white" data-testid="spend-lines-activity">
            <option :value="null">All</option>
            <option v-for="a in activities" :key="a" :value="a">{{ a }}</option>
          </select>
        </label>
        <button v-if="filtered" type="button" class="underline text-carbon-2" data-testid="spend-lines-reset" @click="reset()">Clear filters</button>
      </div>

      <div class="overflow-x-auto mt-2">
        <table class="w-full text-[13px]" data-testid="spend-lines-table">
          <thead>
            <tr class="text-left text-carbon-2 text-[12px]">
              <th v-if="view === 'manager'" scope="col" class="font-semibold py-1 pr-2">Person</th>
              <th scope="col" class="font-semibold pr-2">When</th>
              <th scope="col" class="font-semibold pr-2">Tool</th>
              <th scope="col" class="font-semibold pr-2">Activity</th>
              <th scope="col" class="font-semibold pr-2">How it got here</th>
              <th scope="col" class="font-semibold text-right pr-2">This window</th>
              <th scope="col" class="font-semibold text-right">Tokens</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="l in shown" :key="`${l.teammate_id ?? 'me'}|${l.key}`" class="border-t border-calm-2 align-top" :data-testid="`spend-line-${l.kind}`">
              <td v-if="view === 'manager'" class="py-1.5 pr-2">{{ l.display_name }}</td>
              <td class="pr-2 whitespace-nowrap">{{ whenOf(l) }}<span v-if="l.kind === 'source-day'" class="block text-[11px] text-carbon-3">{{ l.source_label }}</span></td>
              <td class="pr-2">{{ l.tool_label }}<span v-if="l.surface_label" class="block text-[11px] text-carbon-3">{{ l.surface_label }}</span></td>
              <td class="pr-2">
                <span v-for="a in l.activities" :key="a.activity ?? NO_ACTIVITY" class="inline-block mr-1 mb-0.5 px-1.5 rounded bg-calm-2 text-[11px]" :data-testid="`spend-line-activity-${a.activity ?? 'none'}`">
                  {{ a.activity ?? NO_ACTIVITY }} · {{ fmtUsd(Number(a.cost_usd)) }}
                </span>
              </td>
              <td class="pr-2 text-carbon-2">{{ basisText(l) }}</td>
              <td class="text-right tabular-nums pr-2">
                {{ fmtUsd(costOf(l)) }}
                <span v-if="resumed(l)" class="block text-[11px] text-carbon-3" data-testid="spend-line-lifetime">{{ fmtUsd(Number(l.lifetime_cost_usd)) }} on this budget in all</span>
              </td>
              <td class="text-right tabular-nums">{{ l.tokens.toLocaleString('en-US') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="text-[11px] text-carbon-3 mt-2" data-testid="spend-lines-foot">
        <template v-if="filtered">{{ shown.length }} of {{ lines.length }} lines shown, {{ fmtUsd(shownUsd) }}. </template>
        Total {{ fmtUsd(Number(data?.total_usd ?? 0)) }} in this window<template v-if="data?.more">; only the {{ data.limit }} largest lines are listed ({{ fmtUsd(Number(data.listed_usd)) }}), and the filters apply to those</template>.
      </p>
    </template>
  </UiCard>
</template>
