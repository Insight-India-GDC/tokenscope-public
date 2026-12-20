<script setup lang="ts">
import { ref } from 'vue'
import type { CampaignOptionsBody } from '#shared/finops/campaigns'
import { mutationErrorDetail } from '../../../composables/useApiError'
import { emptyForm, toInput, type CampaignFormState } from '../../../utils/finops-campaign-form'

definePageMeta({ layout: 'finops', middleware: 'finops' })
useHead({ title: 'New campaign | FinOps' })

const { data: options, error, pending, refresh } = await useFetch<CampaignOptionsBody>('/api/v1/finops/campaigns/options', {
  key: 'finops-campaign-options',
  retry: false,
})

const crumbs = [
  { label: 'FinOps', to: '/finops' },
  { label: 'Campaigns', to: '/finops/campaigns' },
  { label: 'New campaign' },
]

const saving = ref(false)
const saveError = ref<string | null>(null)

async function create(form: CampaignFormState) {
  const body = toInput(form)
  if (!body) return
  saving.value = true
  saveError.value = null
  try {
    const res = await $fetch<{ id: string }>('/api/v1/finops/campaigns', { method: 'POST', body })
    await navigateTo(`/finops/campaigns/${res.id}`)
  } catch (e: unknown) {
    saveError.value = mutationErrorDetail(
      e,
      'The campaign was not created.',
      'The campaign may have been created. Check the campaign list before trying again.',
    )
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="max-w-[1000px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-campaign-new">
    <UiBreadcrumb :crumbs="crumbs" class="mb-3" />
    <UiPageHead eyebrow="FinOps" title="New campaign" sub="One practice, one audience, measured against the 8 weeks before the start." />
    <UiFetchErrorBanner v-if="error" :error="error" label="the campaign choices" class="mb-4" @retry="refresh" />
    <p v-else-if="pending && !options" class="text-sm text-carbon-2" role="status">Loading…</p>
    <FinopsCampaignForm
      v-else-if="options"
      :options="options"
      :initial="emptyForm(options.clock)"
      :locked="false"
      submit-label="Create campaign"
      :saving="saving"
      :error="saveError"
      cancel-to="/finops/campaigns"
      @submit="create"
    />
  </div>
</template>
