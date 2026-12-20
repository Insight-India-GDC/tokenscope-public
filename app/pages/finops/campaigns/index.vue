<script setup lang="ts">
import { MEASURE_LABELS, type CampaignListBody } from '#shared/finops/campaigns'
import { formatDay } from '../../../utils/finops-format'
import { beforeAfterText, peopleWord, progressText } from '../../../utils/finops-campaign'

definePageMeta({ layout: 'finops', middleware: 'finops' })
useHead({ title: 'Campaigns | FinOps' })

const { data, error, pending, refresh } = await useFetch<CampaignListBody>('/api/v1/finops/campaigns', {
  key: 'finops-campaigns',
  retry: false,
})
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-campaigns">
    <UiPageHead
      eyebrow="FinOps"
      title="Campaigns"
      sub="Ask a group to change one practice, then measure it against the 8 weeks before, with the rest of the organisation for reference."
    >
      <template #actions>
        <UiButton kind="primary" to="/finops/campaigns/new" data-testid="campaigns-new">New campaign</UiButton>
      </template>
    </UiPageHead>

    <UiFetchErrorBanner v-if="error" :error="error" label="campaigns" class="mb-4" @retry="refresh" />
    <p v-else-if="pending && !data" class="text-sm text-carbon-2" role="status" data-testid="campaigns-loading">Loading campaigns…</p>

    <template v-else-if="data">
      <UiCard v-if="!data.campaigns.length" data-testid="campaigns-empty">
        <UiEmptyState
          :headline="data.archived.length ? 'No campaigns in progress' : 'No campaigns yet'"
          sub="A campaign asks a group to change one practice, such as using Sonnet by default for routine work, and shows whether it moved at day 30, 60 and 90."
        >
          <UiButton kind="primary" to="/finops/campaigns/new" data-testid="campaigns-empty-new">New campaign</UiButton>
        </UiEmptyState>
      </UiCard>

      <UiCard v-else flush class="mb-6" data-testid="campaigns-active">
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <caption class="sr-only">Campaigns in progress or waiting to start</caption>
            <thead>
              <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                <th scope="col" class="px-6 py-3 font-bold">Campaign</th>
                <th scope="col" class="px-3 py-3 font-bold">Audience</th>
                <th scope="col" class="px-3 py-3 font-bold">Progress</th>
                <th scope="col" class="px-3 py-3 font-bold">Latest checkpoint</th>
                <th scope="col" class="px-6 py-3 font-bold">Owner</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in data.campaigns" :key="row.campaign.id" class="border-t border-calm-2" data-testid="campaigns-row">
                <th scope="row" class="px-6 py-3 text-left font-semibold align-top">
                  <NuxtLink :to="`/finops/campaigns/${row.campaign.id}`" class="text-brand-harmony hover:underline">{{ row.campaign.name }}</NuxtLink>
                  <span class="block text-xs font-normal text-carbon-2">{{ row.campaign.lever }} {{ row.campaign.leverName }}</span>
                </th>
                <td class="px-3 py-3 align-top">
                  {{ row.audienceName }}
                  <span v-if="row.members !== null" class="block text-xs text-carbon-2" data-testid="campaigns-row-members">{{ peopleWord(row.members) }}</span>
                </td>
                <td class="px-3 py-3 align-top">
                  {{ progressText(row.dayIndex, row.campaign.startDay) }}
                  <span v-if="row.computedThrough" class="block text-xs text-carbon-2">Worked out through {{ formatDay(row.computedThrough) }}</span>
                  <span v-else class="block text-xs text-carbon-2">Figures after the next update</span>
                </td>
                <td class="px-3 py-3 align-top tabular-nums">
                  <template v-if="row.latest">
                    Day {{ row.latest.day }}: {{ beforeAfterText(row.latest.primary.measure, row.latest.primary.audience) }}
                    <span class="block text-xs text-carbon-2">{{ MEASURE_LABELS[row.latest.primary.measure] }}</span>
                  </template>
                  <span v-else class="text-carbon-2">None reached yet</span>
                </td>
                <td class="px-6 py-3 align-top">{{ row.campaign.owner.name }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </UiCard>

      <section v-if="data.archived.length" aria-labelledby="campaigns-archived-title" class="mt-8" data-testid="campaigns-archived">
        <h2 id="campaigns-archived-title" class="text-lg font-bold text-carbon m-0 mb-1">Archived</h2>
        <p class="text-xs text-carbon-2 m-0 mb-3">No longer updated. Each shows its last result, as of the day it was archived.</p>
        <UiCard flush>
          <ul class="list-none m-0 p-0">
            <li v-for="row in data.archived" :key="row.campaign.id" class="border-t first:border-t-0 border-calm-2 px-6 py-3 flex flex-wrap items-baseline justify-between gap-2" data-testid="campaigns-archived-row">
              <NuxtLink :to="`/finops/campaigns/${row.campaign.id}`" class="font-semibold text-brand-harmony hover:underline">{{ row.campaign.name }}</NuxtLink>
              <span class="text-xs text-carbon-2">
                {{ row.audienceName }}<template v-if="row.campaign.archivedAt">, as of {{ formatDay(row.campaign.archivedAt.slice(0, 10)) }}</template>
              </span>
            </li>
          </ul>
        </UiCard>
      </section>
    </template>
  </div>
</template>
