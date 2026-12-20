<script setup lang="ts">
import { useAdminAccess } from '../../../composables/useAdminAccess'
import type { ClassificationHealth, ClassificationRuleRow } from '#shared/classification/rules'
import type { ClassificationSwitchData } from '../../../components/admin/ClassificationSwitchCard.vue'
import type { ClassificationVocabularyItem } from '../../../components/admin/ClassificationRulesCard.vue'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isPlatform } = useAdminAccess()

interface ClassificationState {
  now: string
  switch: ClassificationSwitchData
  rules: ClassificationRuleRow[]
  rule_limit: number
  vocabulary: ClassificationVocabularyItem[]
}

const {
  data,
  error: fetchError,
  refresh,
} = useLazyFetch<ClassificationState | null>('/api/v1/admin/classification', {
  server: false,
  default: () => null,
  immediate: isPlatform.value,
})
const {
  data: health,
  error: healthError,
  refresh: refreshHealth,
} = useLazyFetch<ClassificationHealth | null>('/api/v1/admin/classification/health', {
  server: false,
  default: () => null,
  immediate: isPlatform.value,
})

async function reload() {
  await Promise.all([refresh(), refreshHealth()])
  if (import.meta.client) window.dispatchEvent(new Event('classification-changed'))
}
</script>

<template>
  <div
    class="max-w-[1600px] mx-auto px-10 py-8 pb-20"
    data-testid="admin-policy-classification"
    data-admin-page="/admin/policies/classification"
  >
    <UiPageHead
      eyebrow="Settings"
      title="Auto-classification"
      sub="Places each person's work in a project and splits it by activity, with no tagging."
    />
    <p v-if="!isPlatform" class="text-sm text-carbon-2">
      Only an Admin can view or change auto-classification.
    </p>
    <div v-else class="grid gap-6 max-w-5xl">
      <UiFetchErrorBanner
        v-if="fetchError"
        :error="fetchError"
        label="the classification settings"
        @retry="refresh"
      />
      <AdminPageSkeleton v-else-if="data == null" :rows="3" :toolbar="false" />
      <template v-else>
        <AdminClassificationSwitchCard :value="data.switch" @changed="reload" />
        <AdminClassificationHealthCard v-if="health" :health="health" />
        <UiFetchErrorBanner
          v-else-if="healthError"
          :error="healthError"
          label="the classification health"
          @retry="refreshHealth"
        />
        <AdminClassificationRulesCard
          :rules="data.rules"
          :limit="data.rule_limit"
          :vocabulary="data.vocabulary"
          @changed="reload"
        />
      </template>
    </div>
  </div>
</template>
