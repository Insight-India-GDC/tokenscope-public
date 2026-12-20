<script setup lang="ts">
import { onMounted, ref } from 'vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import { useModalA11y } from '../../composables/useModalA11y'

const props = defineProps<{ target: { id: string; displayName: string } }>()
const emit = defineEmits<{ close: [] }>()

type ReadState = 'verified' | 'pending' | 'denied' | 'unavailable' | 'misconfigured'
interface VerifyResult {
  usage: ReadState
  members: ReadState
}

const READ_LABELS: Record<ReadState, string> = {
  verified: 'Verified',
  pending: 'Key pending',
  denied: 'Access denied',
  unavailable: 'Unavailable',
  misconfigured: 'Check configuration',
}

const dialogEl = ref<HTMLElement | null>(null)
const pending = ref(false)
const failed = ref(false)
const result = ref<VerifyResult | null>(null)

useModalA11y({
  isOpen: () => true,
  dialogEl,
  onClose: () => emit('close'),
})

async function verify() {
  pending.value = true
  failed.value = false
  result.value = null
  try {
    result.value = await $fetch<VerifyResult>('/api/v1/admin/reconciliation/openai/verify', {
      method: 'POST',
      body: { enterpriseId: props.target.id },
    })
  } catch {
    failed.value = true
  } finally {
    pending.value = false
  }
}

onMounted(verify)
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4" @click.self="emit('close')">
    <div
      ref="dialogEl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="openai-verify-title"
      class="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl"
      data-testid="openai-verify-dialog"
    >
      <div class="flex items-start justify-between gap-4">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">OpenAI connection check</div>
          <h3 id="openai-verify-title" class="text-base font-bold text-carbon">{{ target.displayName }}</h3>
        </div>
        <UiButton autofocus kind="ghost" size="sm" @click="emit('close')">Close</UiButton>
      </div>

      <div class="mt-4" aria-live="polite" :aria-busy="pending">
        <p v-if="pending" class="text-sm text-carbon-2">Checking usage and member access…</p>
        <p v-else-if="failed" class="text-sm text-rag-red" role="alert">Could not verify the OpenAI connection.</p>
        <dl v-else-if="result" class="space-y-2 text-sm">
          <div class="flex items-center justify-between gap-3">
            <dt>Workspace usage</dt>
            <dd><UiBadge :kind="result.usage === 'verified' ? 'rag-green' : 'neutral'" data-testid="openai-verify-usage">{{ READ_LABELS[result.usage] }}</UiBadge></dd>
          </div>
          <div class="flex items-center justify-between gap-3">
            <dt>Workspace members</dt>
            <dd><UiBadge :kind="result.members === 'verified' ? 'rag-green' : 'neutral'" data-testid="openai-verify-members">{{ READ_LABELS[result.members] }}</UiBadge></dd>
          </div>
        </dl>
      </div>

      <p class="mt-4 text-xs text-carbon-3">
        This check tests access. Usage coverage comes from the workspace's completed pulls.
        For response shapes, use Provider wire shape in Diagnostics.
      </p>
      <UiButton v-if="failed" kind="secondary" size="sm" class="mt-4" data-testid="openai-verify-retry" @click="verify">Try again</UiButton>
    </div>
  </div>
</template>
