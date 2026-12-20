<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CampaignDetailBody, CampaignOptionsBody } from '#shared/finops/campaigns'
import { mutationErrorDetail } from '../../../../composables/useApiError'
import { formFromSummary, toPatch, type CampaignFormState } from '../../../../utils/finops-campaign-form'

definePageMeta({ layout: 'finops', middleware: 'finops' })

const route = useRoute()
const id = computed(() => String(route.params.id ?? ''))

const [detail, opts] = await Promise.all([
  useFetch<CampaignDetailBody>(() => `/api/v1/finops/campaigns/${encodeURIComponent(id.value)}`, {
    key: computed(() => `finops-campaign-${id.value}`),
    retry: false,
  }),
  useFetch<CampaignOptionsBody>('/api/v1/finops/campaigns/options', { key: 'finops-campaign-options', retry: false }),
])
const data = detail.data
const options = opts.data
const error = computed(() => detail.error.value ?? opts.error.value)
const pending = computed(() => detail.pending.value || opts.pending.value)
function retry() {
  detail.refresh()
  opts.refresh()
}

useHead({ title: computed(() => `Edit ${data.value?.campaign.name ?? 'campaign'} | FinOps`) })

const back = computed(() => `/finops/campaigns/${id.value}`)
const crumbs = computed(() => [
  { label: 'FinOps', to: '/finops' },
  { label: 'Campaigns', to: '/finops/campaigns' },
  { label: data.value?.campaign.name ?? 'Campaign', to: back.value },
  { label: 'Edit' },
])
const initial = computed(() => (data.value ? formFromSummary(data.value.campaign) : null))
const locked = computed(() => !!data.value?.campaign.locked)

const saving = ref(false)
const saveError = ref<string | null>(null)

async function save(form: CampaignFormState) {
  if (!initial.value) return
  const body = toPatch(form, initial.value, locked.value)
  if (!body) return
  if (!Object.keys(body).length) return navigateTo(back.value)
  saving.value = true
  saveError.value = null
  try {
    await $fetch(`/api/v1/finops/campaigns/${encodeURIComponent(id.value)}`, { method: 'PATCH', body })
    await detail.refresh()
    await navigateTo(back.value)
  } catch (e: unknown) {
    saveError.value = mutationErrorDetail(e, 'The changes were not saved.', 'The changes may have been saved. Open the campaign to check before trying again.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="max-w-[1000px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-campaign-edit">
    <UiBreadcrumb :crumbs="crumbs" class="mb-3" />
    <UiPageHead eyebrow="FinOps" :title="data ? `Edit ${data.campaign.name}` : 'Edit campaign'" />
    <UiFetchErrorBanner v-if="error" :error="error" label="the campaign" class="mb-4" @retry="retry" />
    <p v-else-if="pending && !(data && options)" class="text-sm text-carbon-2" role="status">Loading…</p>
    <UiCard v-else-if="data?.campaign.archivedAt" data-testid="campaign-edit-archived">
      <p class="text-sm text-carbon-2 m-0">This campaign is archived. Restore it from its page to change it.</p>
    </UiCard>
    <FinopsCampaignForm
      v-else-if="data && options && initial"
      :options="options"
      :initial="initial"
      :locked="locked"
      submit-label="Save changes"
      :saving="saving"
      :error="saveError"
      :cancel-to="back"
      @submit="save"
    />
  </div>
</template>
