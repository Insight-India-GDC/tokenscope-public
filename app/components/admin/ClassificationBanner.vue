<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { apiErrorDetail } from '../../composables/useApiError'
import { classificationDateLine } from '#shared/classification/copy'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

interface BannerData {
  switch: { state: 'on' | 'pending' | 'off'; on_from: string | null }
}

const { isPlatform } = useAdminAccess()
const pendingFrom = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

const { timeZone } = useViewerZone()
const dateFormat = (d: Date) => fmtInstant(d.toISOString(), timeZone.value)

async function load() {
  if (!isPlatform.value) return
  try {
    const res = await $fetch<BannerData>('/api/v1/admin/classification')
    pendingFrom.value = res.switch.state === 'pending' ? res.switch.on_from : null
  } catch {
    pendingFrom.value = null
  }
}

async function keepOff() {
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/classification/switch', {
      method: 'PUT',
      body: { action: 'keep-off' },
    })
    pendingFrom.value = null
    window.dispatchEvent(new Event('classification-changed'))
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Save failed')
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void load()
  window.addEventListener('classification-changed', load)
})
onBeforeUnmount(() => window.removeEventListener('classification-changed', load))
</script>

<template>
  <div
    v-if="pendingFrom"
    class="max-w-[1600px] w-full mx-auto px-10 pt-3"
    data-testid="classification-banner"
  >
    <div
      class="flex flex-wrap items-center gap-3 rounded-md border border-brand-zeal/40 bg-brand-zeal-lite px-4 py-3 text-sm text-carbon"
      role="status"
    >
      <span class="font-semibold">{{ classificationDateLine(pendingFrom, dateFormat) }}.</span>
      <span class="text-carbon-2"
        >It places each person's work in a project and splits it by activity.</span
      >
      <NuxtLink
        to="/admin/policies/classification"
        class="font-semibold text-brand-harmony underline"
        >What it reads and sends</NuxtLink
      >
      <UiButton
        kind="secondary"
        size="sm"
        :disabled="busy"
        data-testid="classification-banner-keep-off"
        class="ml-auto"
        @click="keepOff"
      >
        Keep it off
      </UiButton>
      <p v-if="error" class="w-full text-xs text-rag-red" role="alert">{{ error }}</p>
    </div>
  </div>
</template>
