<script setup lang="ts">
import { computed } from 'vue'
import type { OpportunitiesBody } from '#shared/finops/opportunities'
import { FINOPS_MIN_GROUP, FINOPS_WINDOW_DAYS, LEVER_NAMES, LICENCE_IDLE_DAYS, WINDOW_TO_MONTH } from '#shared/finops/levers'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { formatDay, formatPct, formatRange, licenceStatus, usdWhole } from '../../utils/finops-format'

definePageMeta({ layout: 'finops', middleware: 'finops' })
useHead({ title: 'Opportunities | FinOps' })

const route = useRoute()
// why(rbac): the seat price pages are open to the organisation-wide Admin only, so only that viewer gets the link; the FinOps role reads where to ask.
const { isPlatform } = useAdminAccess()
const router = useRouter()
const regionId = computed<string | null>(() => (typeof route.query.region === 'string' ? route.query.region : null))

const { data, error, refresh } = await useFetch<OpportunitiesBody>('/api/v1/finops/opportunities', {
  key: 'finops-opportunities',
  query: computed(() => (regionId.value ? { region: regionId.value } : {})),
  retry: false,
})

function pickRegion(id: string | null) {
  router.replace({ query: id ? { region: id } : {} })
}

const exportHref = computed(() => `/api/v1/finops/export${regionId.value ? `?region=${encodeURIComponent(regionId.value)}` : ''}`)
const ready = computed(() => !!data.value?.clock.leverDay)
const practiceMax = computed(() => Math.max(0, ...(data.value?.practiceLevers ?? []).map((l) => l.range?.high ?? 0)))
const licenceRows = computed(() => (data.value?.licenceLevers ?? []).map((l) => ({ ...l, status: licenceStatus(l) })))
const licenceMax = computed(() => Math.max(0, ...(data.value?.licenceLevers ?? []).map((l) => l.range?.high ?? 0)))
const unitTotal = computed(() =>
  (data.value?.units ?? []).reduce((a, u) => ({ low: a.low + u.range.low, high: a.high + u.range.high }), { low: 0, high: 0 }),
)
const windowLabel = computed(() =>
  data.value?.clock.leverDay ? `${formatDay(data.value.clock.windowStart)} to ${formatDay(data.value.clock.leverDay)}` : '',
)
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-opportunities">
    <UiPageHead
      eyebrow="FinOps"
      title="Opportunities"
      :sub="`What could be saved each month, from the last ${FINOPS_WINDOW_DAYS} settled days of AI coding assistant spend.`"
    />

    <UiFetchErrorBanner v-if="error" :error="error" class="mb-4" @retry="refresh" />

    <template v-else-if="data">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div class="flex flex-wrap gap-1.5" role="group" aria-label="Scope" data-testid="finops-scope">
          <button
            type="button"
            class="text-[12px] rounded-full px-3 py-1 border transition-colors"
            :class="regionId === null ? 'bg-brand-harmony text-white border-brand-harmony' : 'border-calm-2 text-carbon-2 hover:text-carbon'"
            :aria-pressed="regionId === null"
            @click="pickRegion(null)"
          >Organisation</button>
          <button
            v-for="r in data.scope.regions"
            :key="r.id"
            type="button"
            class="text-[12px] rounded-full px-3 py-1 border transition-colors"
            :class="regionId === r.id ? 'bg-brand-harmony text-white border-brand-harmony' : 'border-calm-2 text-carbon-2 hover:text-carbon'"
            :aria-pressed="regionId === r.id"
            @click="pickRegion(r.id)"
          >{{ r.name }}</button>
        </div>
        <a
          v-if="ready"
          :href="exportHref"
          download
          class="inline-flex items-center px-3 py-1.5 rounded-md border border-calm-2 text-sm font-semibold text-carbon-2 hover:text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony"
          data-testid="finops-export"
        >Export CSV (FOCUS)</a>
      </div>

      <UiEmptyState
        v-if="!ready"
        data-testid="finops-empty"
        headline="No savings figures yet"
        sub="The FinOps savings snapshot runs every hour and records the last settled day. Figures appear here after its first run."
      />

      <template v-else>
        <p class="text-[12px] text-carbon-3 -mt-3 mb-5" data-testid="finops-window">
          Spend from {{ windowLabel }} (UTC days). Savings are ranges: the low end is the cautious estimate.
        </p>
        <UiWarning v-if="data.peoplePending > 0" class="-mt-2 mb-5" data-testid="finops-people-pending">
          Savings for {{ data.peoplePending }} {{ data.peoplePending === 1 ? 'person' : 'people' }} in this view are not worked out for
          this day yet, so these figures and the export leave them out and may be lower than the real savings.
        </UiWarning>

        <section aria-label="Key figures" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 mb-6">
          <UiCard data-testid="finops-kpi-cache">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Cache hit rate</h2>
              <FinopsKpiPill :tone="data.kpis.cacheHitRate.tone" />
            </div>
            <p class="text-[28px] font-bold text-carbon m-0 mt-2 tabular-nums">{{ formatPct(data.kpis.cacheHitRate.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of all prompt tokens, cache writes included, read from cache. Good at 50% or more.</p>
          </UiCard>
          <UiCard data-testid="finops-kpi-model-fit">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Model fit</h2>
              <FinopsKpiPill :tone="data.kpis.modelFit.tone" />
            </div>
            <p class="text-[28px] font-bold text-carbon m-0 mt-2 tabular-nums">{{ formatPct(data.kpis.modelFit.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of spend on the most capable models. Good at 50% or less.</p>
          </UiCard>
          <UiCard data-testid="finops-kpi-anomaly">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Anomaly cost</h2>
              <FinopsKpiPill :tone="data.kpis.anomalyShare.tone" />
            </div>
            <p class="text-[28px] font-bold text-carbon m-0 mt-2 tabular-nums">{{ formatPct(data.kpis.anomalyShare.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of spend on days over three times a person's usual day. Good under 2%.</p>
          </UiCard>
          <UiCard data-testid="finops-kpi-dev-day">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Cost per active developer day</h2>
            <p class="text-[28px] font-bold text-carbon m-0 mt-2 tabular-nums">
              {{ data.kpis.costPerDevDay.mean === null ? 'No data' : usdWhole(data.kpis.costPerDevDay.mean) }}
            </p>
            <p class="text-xs text-carbon-2 m-0">
              Median {{ data.kpis.costPerDevDay.p50 === null ? 'n/a' : usdWhole(data.kpis.costPerDevDay.p50) }},
              90th percentile {{ data.kpis.costPerDevDay.p90 === null ? 'n/a' : usdWhole(data.kpis.costPerDevDay.p90) }}
            </p>
          </UiCard>
        </section>

        <UiCard class="mb-6" data-testid="finops-headline">
          <div class="flex flex-wrap items-end justify-between gap-6">
            <div>
              <p class="text-[32px] font-bold tracking-[-1px] text-carbon m-0 tabular-nums">{{ formatRange(data.headline) }} a month</p>
              <p class="text-sm text-carbon-2 m-0 mt-1">
                could be saved, across {{ data.peopleCount }} {{ data.peopleCount === 1 ? 'person' : 'people' }} spending about {{ usdWhole(data.spendUsd * WINDOW_TO_MONTH) }} a month ({{ usdWhole(data.spendUsd) }} in the last {{ FINOPS_WINDOW_DAYS }} days). Levers overlap, so this total counts each dollar of spend once.
              </p>
            </div>
            <FinopsHistoryLine :points="data.history" />
          </div>
        </UiCard>

        <UiCard class="mb-6" flush data-testid="finops-levers">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">Savings by lever</h2>
            <p class="text-xs text-carbon-2 m-0 mt-1">Each lever's own potential. Levers overlap, do not add.</p>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by lever, a month. Levers overlap, do not add.</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">Practice lever</th>
                  <th scope="col" class="px-3 py-2 font-bold w-1/3"><span class="sr-only">Range bar</span></th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold text-right">People</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in data.practiceLevers" :key="l.lever" class="border-t border-calm-2" :data-testid="`finops-lever-${l.lever}`">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ l.lever }} {{ l.name }}</th>
                  <td class="px-3 py-2">
                    <FinopsRangeBar v-if="l.range" :range="l.range" :max="practiceMax" />
                    <p v-if="l.basis" class="text-[11px] text-carbon-3 m-0 mt-1" :data-testid="`finops-lever-basis-${l.lever}`">{{ l.basis }}</p>
                  </td>
                  <td class="px-3 py-2 tabular-nums">{{ l.notPriced ?? (l.range ? formatRange(l.range) : 'Per person only') }}</td>
                  <td class="px-6 py-2 text-right tabular-nums">{{ l.people }}</td>
                </tr>
              </tbody>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3 border-t border-calm-2">
                  <th scope="col" class="px-6 py-2 font-bold">Licence lever</th>
                  <th scope="col" class="px-3 py-2 font-bold"><span class="sr-only">Range bar</span></th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold">Idle seats</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in licenceRows" :key="l.lever" class="border-t border-calm-2" :data-testid="`finops-lever-${l.lever}`">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ l.name }}</th>
                  <td class="px-3 py-2"><FinopsRangeBar v-if="l.range" :range="l.range" :max="licenceMax" /></td>
                  <td class="px-3 py-2" :data-testid="`finops-licence-status-${l.lever}`">
                    <template v-if="l.status">
                      {{ l.status.text }}<template v-if="l.status.place">
                        An Admin sets it in
                        <NuxtLink v-if="isPlatform" :to="l.status.place.to" class="text-brand-harmony hover:underline">{{ l.status.place.label }}</NuxtLink><template v-else>{{ l.status.place.label }}</template>.
                      </template>
                    </template>
                    <span v-else class="tabular-nums">{{ formatRange(l.range) }}</span>
                  </td>
                  <td class="px-6 py-2 text-carbon-2 tabular-nums">{{ l.idleSeats === null ? 'n/a' : `${l.idleSeats} ${l.idleSeats === 1 ? 'seat' : 'seats'}, no use in ${LICENCE_IDLE_DAYS[l.lever]} days` }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </UiCard>

        <UiCard class="mb-6" flush data-testid="finops-units">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">By {{ BU_LABEL }}</h2>
            <p v-if="!data.namedPeople" class="text-xs text-carbon-2 m-0 mt-1">
              {{ BU_LABEL_PLURAL }} with fewer than {{ FINOPS_MIN_GROUP }} people are shown together.
            </p>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by {{ BU_LABEL }}, a month</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">{{ BU_LABEL }}</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">People</th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold">Top lever</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="u in data.units" :key="`${u.kind}-${u.unitId ?? u.name}`" class="border-t border-calm-2" data-testid="finops-unit-row">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ u.name }}</th>
                  <td class="px-3 py-2 text-right tabular-nums">{{ u.people }}</td>
                  <td class="px-3 py-2 tabular-nums">{{ formatRange(u.range) }}</td>
                  <td class="px-6 py-2 text-carbon-2">{{ u.topLever ?? 'None' }}</td>
                </tr>
              </tbody>
              <tfoot>
                <tr class="border-t-2 border-calm-2 font-semibold">
                  <th scope="row" class="px-6 py-2 text-left">Total</th>
                  <td />
                  <td class="px-3 py-2 tabular-nums" data-testid="finops-units-total">{{ formatRange(unitTotal) }}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </UiCard>

        <UiCard class="mb-6" flush data-testid="finops-projects">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">By project</h2>
            <p class="text-xs text-carbon-2 m-0 mt-1">
              Open a project to see each lever across its members.
              <template v-if="data.hiddenSmallProjects > 0">
                {{ data.hiddenSmallProjects }} {{ data.hiddenSmallProjects === 1 ? 'project' : 'projects' }} with fewer than {{ FINOPS_MIN_GROUP }} people {{ data.hiddenSmallProjects === 1 ? 'is' : 'are' }} not shown.
              </template>
            </p>
          </div>
          <div v-if="data.projects.length" class="overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by project, a month</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">Project</th>
                  <th scope="col" class="px-3 py-2 font-bold">{{ BU_LABEL }}</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">Members</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">Spend in window</th>
                  <th scope="col" class="px-6 py-2 font-bold">$ a month</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in data.projects" :key="p.projectId" class="border-t border-calm-2" data-testid="finops-project-row">
                  <th scope="row" class="px-6 py-2 text-left font-semibold">
                    <NuxtLink :to="`/finops/projects/${p.projectId}`" class="text-brand-harmony hover:underline">{{ p.code }} {{ p.name }}</NuxtLink>
                  </th>
                  <td class="px-3 py-2 text-carbon-2">{{ p.unitName ?? 'None' }}</td>
                  <td class="px-3 py-2 text-right tabular-nums">{{ p.members }}</td>
                  <td class="px-3 py-2 text-right tabular-nums">{{ usdWhole(p.spendUsd) }}</td>
                  <td class="px-6 py-2 tabular-nums">{{ formatRange(p.range) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">No project has spend in the window.</p>
        </UiCard>

        <UiCard flush data-testid="finops-people">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">People with the largest opportunity</h2>
          </div>
          <p v-if="data.people === null" class="px-6 pb-5 text-sm text-carbon-2 m-0" data-testid="finops-people-off">
            Named people are turned off for FinOps in this organisation. An Admin can turn them on under Detection thresholds, in the Governance dials; each person is then told on My usage.
          </p>
          <template v-else>
            <p class="px-6 text-xs text-carbon-2 m-0">Sorted by dollars, for coaching. Opening a person is recorded in the audit trail.</p>
            <div v-if="data.people.length" class="overflow-x-auto mt-2">
              <table class="w-full text-sm">
                <caption class="sr-only">People with the largest opportunity, a month</caption>
                <thead>
                  <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                    <th scope="col" class="px-6 py-2 font-bold">Person</th>
                    <th scope="col" class="px-3 py-2 font-bold">{{ BU_LABEL }}</th>
                    <th scope="col" class="px-3 py-2 font-bold">Main lever</th>
                    <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                    <th scope="col" class="px-6 py-2 font-bold">Practice trial started</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="p in data.people" :key="p.teammateId" class="border-t border-calm-2" data-testid="finops-person-row">
                    <th scope="row" class="px-6 py-2 text-left font-semibold">
                      <NuxtLink :to="`/finops/people/${p.teammateId}`" class="text-brand-harmony hover:underline">{{ p.name }}</NuxtLink>
                    </th>
                    <td class="px-3 py-2 text-carbon-2">{{ p.unitName ?? 'None' }}</td>
                    <td class="px-3 py-2 text-carbon-2">{{ p.mainLever ? `${p.mainLever} ${LEVER_NAMES[p.mainLever]}` : 'None' }}</td>
                    <td class="px-3 py-2 tabular-nums">{{ formatRange(p.range) }}</td>
                    <td class="px-6 py-2 text-carbon-2">{{ p.trialStarted ? 'Yes' : 'No' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">Nobody has a saving in the window.</p>
          </template>
        </UiCard>
      </template>
    </template>
  </div>
</template>
