<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { CLASSIFICATION_NOTICE, classificationDateLine } from '#shared/classification/copy'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

export interface ClassificationSwitchData {
  state: 'on' | 'pending' | 'off'
  on_from: string | null
}

const props = defineProps<{ value: ClassificationSwitchData }>()
const emit = defineEmits<{ changed: [] }>()

const { timeZone } = useViewerZone()
const dateFormat = (d: Date) => fmtInstant(d.toISOString(), timeZone.value)

const headline = computed(() => {
  if (props.value.state === 'off') return 'Auto-classification is off'
  if (props.value.state === 'pending')
    return classificationDateLine(props.value.on_from, dateFormat)
  return 'Auto-classification is on'
})

const busy = ref(false)
const error = ref<string | null>(null)

async function act(action: 'on-now' | 'keep-off') {
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/classification/switch', { method: 'PUT', body: { action } })
    emit('changed')
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Save failed')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiCard accent="harmony" data-testid="classification-switch">
    <div class="flex items-start justify-between gap-4">
      <div class="min-w-0">
        <h2 class="text-lg font-bold text-carbon" data-testid="classification-switch-headline">
          {{ headline }}
        </h2>
        <p
          class="text-[12px] text-carbon-3 mt-1 leading-relaxed"
          data-testid="classification-notice"
        >
          {{ CLASSIFICATION_NOTICE }}
        </p>
        <p v-if="value.state === 'pending'" class="text-[12px] text-carbon-2 mt-2">
          Until then nothing is classified and work is placed as it is today. Keep it off to stay
          that way, or turn it on now.
        </p>
        <p v-else-if="value.state === 'off'" class="text-[12px] text-carbon-2 mt-2">
          The server refuses detected work, ignores repository bindings and default Copilot
          projects, and places work as it did before.
        </p>
        <p v-else class="text-[12px] text-carbon-2 mt-2">
          Turning it off stops rule classification, repository bindings and the default Copilot
          project together; nothing already recorded is deleted.
        </p>
      </div>
      <div class="flex shrink-0 gap-2">
        <UiButton
          v-if="value.state !== 'off'"
          kind="secondary"
          size="sm"
          :disabled="busy"
          data-testid="classification-keep-off"
          @click="act('keep-off')"
        >
          {{ value.state === 'pending' ? 'Keep it off' : 'Turn off' }}
        </UiButton>
        <UiButton
          v-if="value.state !== 'on'"
          kind="primary"
          size="sm"
          :disabled="busy"
          data-testid="classification-on-now"
          @click="act('on-now')"
        >
          Turn on now
        </UiButton>
      </div>
    </div>
    <p v-if="error" class="text-xs text-rag-red mt-2" role="alert">{{ error }}</p>
  </UiCard>
</template>
