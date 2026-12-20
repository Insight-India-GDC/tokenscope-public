<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectOpportunitiesBody } from '#shared/finops/opportunities'
import { FINOPS_MIN_GROUP, PROJECT_LEVER_COLUMNS, PROJECT_LEVER_NAMES } from '#shared/finops/levers'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { formatDay, formatRange, usdWhole } from '../../../utils/finops-format'

definePageMeta({ layout: 'finops', middleware: 'finops' })

const route = useRoute()
const id = computed(() => String(route.params.id ?? ''))

const { data, error, refresh } = await useFetch<ProjectOpportunitiesBody>(() => `/api/v1/finops/projects/${encodeURIComponent(id.value)}`, {
  key: computed(() => `finops-project-${id.value}`),
  retry: false,
})

useHead({ title: computed(() => `${data.value?.project.code ?? 'Project'} | FinOps`) })

const crumbs = computed(() => [
  { label: 'FinOps', to: '/finops' },
  { label: 'Opportunities', to: '/finops' },
  { label: data.value ? `${data.value.project.code} ${data.value.project.name}` : 'Project' },
])
const cellMax = computed(() =>
  Math.max(0, ...(data.value?.members ?? []).flatMap((m) => PROJECT_LEVER_COLUMNS.map((c) => m.levers[c.key].high))),
)
const withFinding = computed(() => (data.value?.members ?? []).filter((m) => PROJECT_LEVER_COLUMNS.some((c) => m.levers[c.key].high > 0)).length)
const SHADES = ['bg-brand-harmony/10', 'bg-brand-harmony/20', 'bg-brand-harmony/30'] as const
const shade = (high: number) => {
  if (high <= 0 || cellMax.value <= 0) return 'border border-dashed border-calm-2'
  return SHADES[Math.min(SHADES.length - 1, Math.floor((high / cellMax.value) * SHADES.length))]
}
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-project">
    <UiBreadcrumb :crumbs="crumbs" class="mb-3" />
    <UiFetchErrorBanner v-if="error" :error="error" class="mb-4" @retry="refresh" />

    <template v-else-if="data">
      <UiPageHead eyebrow="Project opportunities" :title="`${data.project.code} ${data.project.name}`" />
      <UiEmptyState
        v-if="!data.clock.leverDay"
        data-testid="finops-project-empty"
        headline="No savings figures yet"
        sub="The FinOps savings snapshot runs every hour and records the last settled day. Figures appear here after its first run."
      />
      <template v-else>
        <UiWarning v-if="data.peoplePending > 0" class="mb-5" data-testid="finops-project-people-pending">
          Savings for {{ data.peoplePending }} {{ data.peoplePending === 1 ? 'person' : 'people' }} who spent on this project are not worked
          out for this day yet, so these figures leave them out and may be lower than the real savings.
        </UiWarning>

        <section aria-label="Project" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 mb-6">
          <UiCard>
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">{{ BU_LABEL }}</h2>
            <p class="text-lg font-semibold text-carbon m-0 mt-2">{{ data.project.unitName ?? 'None' }}</p>
          </UiCard>
          <UiCard>
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Members with spend</h2>
            <p class="text-lg font-semibold text-carbon m-0 mt-2 tabular-nums">{{ data.suppressed ? `Fewer than ${FINOPS_MIN_GROUP}` : data.project.members }}</p>
          </UiCard>
          <UiCard>
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">AI spend in window</h2>
            <p class="text-lg font-semibold text-carbon m-0 mt-2 tabular-nums">{{ data.suppressed ? 'Not shown' : usdWhole(data.project.spendUsd) }}</p>
            <p v-if="data.clock.leverDay" class="text-xs text-carbon-2 m-0">{{ formatDay(data.clock.windowStart) }} to {{ formatDay(data.clock.leverDay) }}</p>
          </UiCard>
          <UiCard>
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Could save, combined</h2>
            <p class="text-lg font-semibold text-carbon m-0 mt-2 tabular-nums" data-testid="finops-project-combined">
              {{ data.combined ? `${formatRange(data.combined)} a month` : 'Not shown' }}
            </p>
            <p class="text-xs text-carbon-2 m-0">Overlap removed.</p>
          </UiCard>
        </section>

        <UiCard v-if="data.suppressed" data-testid="finops-project-suppressed">
          <p class="text-sm text-carbon-2 m-0">
            This project has fewer than {{ FINOPS_MIN_GROUP }} people with spend, and named people are turned off, so its figures are not shown.
          </p>
        </UiCard>

        <template v-else-if="data.totals">
          <UiCard v-if="data.members" class="mb-6" flush data-testid="finops-project-members">
            <div class="px-6 pt-5 pb-2">
              <h2 class="text-lg font-bold text-carbon m-0">Each member by lever</h2>
              <p class="text-xs text-carbon-2 m-0 mt-1">
                Low end of each range, dollars a month (the high end is double). Levers overlap, do not add across a row.
                {{ withFinding }} of {{ data.members.length }} members have a finding.
              </p>
            </div>
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <caption class="sr-only">Each member by lever, dollars a month. Levers overlap, do not add across a row.</caption>
                <thead>
                  <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                    <th scope="col" class="px-6 py-2 font-bold">Member</th>
                    <th scope="col" class="px-3 py-2 font-bold text-right">Spend</th>
                    <th v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" scope="col" class="px-3 py-2 font-bold" :title="PROJECT_LEVER_NAMES[c.key]">{{ c.label }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in data.members" :key="m.teammateId" class="border-t border-calm-2" data-testid="finops-member-row">
                    <th scope="row" class="px-6 py-2 text-left font-semibold">
                      <NuxtLink :to="`/finops/people/${m.teammateId}`" class="text-brand-harmony hover:underline">{{ m.name }}</NuxtLink>
                    </th>
                    <td class="px-3 py-2 text-right tabular-nums">{{ usdWhole(m.spendUsd) }}</td>
                    <td v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" class="px-1 py-1">
                      <div class="h-10 rounded-md flex items-center justify-center font-bold tabular-nums text-carbon" :class="shade(m.levers[c.key].high)">
                        <template v-if="m.levers[c.key].high > 0">{{ usdWhole(m.levers[c.key].low) }}</template>
                        <span v-else class="sr-only">No finding</span>
                      </div>
                    </td>
                  </tr>
                </tbody>
                <tfoot>
                  <tr class="border-t-2 border-calm-2 bg-calm-1" data-testid="finops-member-total">
                    <th scope="row" class="px-6 py-2 text-left font-bold">Project total</th>
                    <td class="px-3 py-2 text-right tabular-nums font-bold">{{ usdWhole(data.project.spendUsd) }}</td>
                    <td v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" class="px-3 py-2 text-center tabular-nums font-bold">{{ usdWhole(data.totals[c.key].low) }}</td>
                  </tr>
                </tfoot>
              </table>
              <p class="px-6 py-3 text-xs text-carbon-2 m-0">
                Context, turn and tool levers are per person, not per project. Shading runs from smaller to larger saving; an empty cell means no finding. Opening a person is recorded in the audit trail.
              </p>
            </div>
          </UiCard>
          <UiCard v-else class="mb-6" data-testid="finops-project-members-off">
            <p class="text-sm text-carbon-2 m-0">Named people are turned off for FinOps in this organisation, so only the project's totals are shown.</p>
          </UiCard>

          <UiCard flush data-testid="finops-project-totals">
            <div class="px-6 pt-5 pb-2">
              <h2 class="text-lg font-bold text-carbon m-0">What the project would save</h2>
              <p class="text-xs text-carbon-2 m-0 mt-1">Each lever's own potential. Levers overlap, do not add.</p>
            </div>
            <table class="w-full text-sm">
              <caption class="sr-only">What the project would save, by lever, a month</caption>
              <tbody>
                <tr v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" class="border-t border-calm-2">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ PROJECT_LEVER_NAMES[c.key] }}</th>
                  <td class="px-6 py-2 tabular-nums">{{ formatRange(data.totals[c.key]) }}</td>
                </tr>
                <tr class="border-t-2 border-calm-2 font-semibold">
                  <th scope="row" class="px-6 py-2 text-left">Combined, overlap removed</th>
                  <td class="px-6 py-2 tabular-nums">{{ formatRange(data.combined) }}</td>
                </tr>
              </tbody>
            </table>
          </UiCard>
        </template>
      </template>
    </template>
  </div>
</template>
