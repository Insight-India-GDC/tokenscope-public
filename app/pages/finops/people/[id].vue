<script setup lang="ts">
import { computed } from 'vue'
import type { PersonOpportunitiesBody } from '#shared/finops/opportunities'
import { LEVER_NAMES, PEOPLE_ONLY_LEVERS, type PracticeLever } from '#shared/finops/levers'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { formatDay, formatRange, usdWhole } from '../../../utils/finops-format'

definePageMeta({ layout: 'finops', middleware: 'finops' })

const route = useRoute()
const id = computed(() => String(route.params.id ?? ''))

const { data, error, refresh } = await useFetch<PersonOpportunitiesBody>(() => `/api/v1/finops/people/${encodeURIComponent(id.value)}`, {
  key: computed(() => `finops-person-${id.value}`),
  retry: false,
})

useHead({ title: computed(() => `${data.value?.person.name ?? 'Person'} | FinOps`) })

const crumbs = computed(() => [
  { label: 'FinOps', to: '/finops' },
  { label: 'Opportunities', to: '/finops' },
  { label: data.value?.person.name ?? 'Person' },
])
const leverMax = computed(() => Math.max(0, ...(data.value?.levers ?? []).map((l) => l.range.high)))
const peopleOnly = computed(() => (data.value?.practiceLevers ?? []).filter((l) => (PEOPLE_ONLY_LEVERS as readonly string[]).includes(l)))
const leverName = (l: string) => (l in LEVER_NAMES ? `${l} ${LEVER_NAMES[l as PracticeLever]}` : l)
</script>

<template>
  <div class="max-w-[1100px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-person">
    <UiBreadcrumb :crumbs="crumbs" class="mb-3" />
    <UiFetchErrorBanner v-if="error" :error="error" class="mb-4" @retry="refresh" />

    <template v-else-if="data">
      <UiPageHead eyebrow="Practice insights" :title="data.person.name" :sub="`${BU_LABEL}: ${data.person.unitName ?? 'None'}`" />
      <p class="text-xs text-carbon-3 -mt-5 mb-6">This opening is recorded in the audit trail.</p>
      <UiWarning v-if="!data.workedOut" class="mb-6" data-testid="finops-person-pending">
        This person's savings are not worked out for this day yet, so none are shown.
      </UiWarning>

      <template v-if="data.workedOut">
        <UiCard class="mb-6" data-testid="finops-person-combined">
          <p class="text-[28px] font-bold text-carbon m-0 tabular-nums">{{ formatRange(data.combined) }} a month</p>
          <p class="text-sm text-carbon-2 m-0 mt-1">
            could be saved, out of {{ usdWhole(data.spendUsd) }} spent
            <template v-if="data.clock.leverDay">from {{ formatDay(data.clock.windowStart) }} to {{ formatDay(data.clock.leverDay) }}</template>.
            Overlap removed.
          </p>
        </UiCard>

        <UiCard class="mb-6" flush data-testid="finops-person-levers">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">By lever</h2>
            <p class="text-xs text-carbon-2 m-0 mt-1">Levers overlap, do not add.</p>
          </div>
          <table class="w-full text-sm">
            <caption class="sr-only">Savings by lever, a month. Levers overlap, do not add.</caption>
            <tbody>
              <tr v-for="l in data.levers.filter((x) => x.range.high > 0)" :key="l.lever" class="border-t border-calm-2">
                <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ l.lever }} {{ l.name }}</th>
                <td class="px-3 py-2 w-1/3"><FinopsRangeBar :range="l.range" :max="leverMax" /></td>
                <td class="px-6 py-2 tabular-nums">{{ formatRange(l.range) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="!data.levers.some((x) => x.range.high > 0)" class="px-6 pb-5 text-sm text-carbon-2 m-0">No lever has a saving in the window.</p>
          <p v-if="peopleOnly.length" class="px-6 pb-5 text-sm text-carbon-2 m-0" data-testid="finops-person-habits">
            Habits with no dollar figure: {{ peopleOnly.map(leverName).join(', ') }}.
          </p>
        </UiCard>

        <UiCard flush data-testid="finops-person-findings">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">What the insights found</h2>
            <p class="text-xs text-carbon-2 m-0 mt-1">The insights behind these figures, from the same rules as My usage.</p>
          </div>
          <ul v-if="data.findings.length" class="list-none m-0 p-0">
            <li v-for="f in data.findings" :key="f.id" class="border-t border-calm-2 px-6 py-3">
              <p class="font-semibold text-carbon m-0">{{ f.headline }}</p>
              <p class="text-xs text-carbon-2 m-0 mt-1">
                {{ f.levers.map(leverName).join(', ') }}<template v-if="f.range">: {{ formatRange(f.range) }} a month</template>
              </p>
            </li>
          </ul>
          <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">No insight applies in this window.</p>
        </UiCard>
      </template>
    </template>
  </div>
</template>
