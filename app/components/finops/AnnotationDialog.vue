<script setup lang="ts">
import { computed, ref, type Ref } from 'vue'
import type { CampaignAnnotation, DayRange } from '#shared/finops/campaigns'
import { ANNOTATION_NOTE_MAX, ANNOTATION_TITLE_MAX } from '#shared/schemas/finops-campaign'
import UiButton from '../ui/Button.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { mutationErrorDetail } from '../../composables/useApiError'
import { formatDay } from '../../utils/finops-format'

const props = defineProps<{ open: boolean; campaignId: string; range: DayRange; defaultDay: string }>()
const emit = defineEmits<{ close: []; saved: [note: CampaignAnnotation] }>()

const day = ref('')
const title = ref('')
const note = ref('')
const onlyThis = ref(true)
const saving = ref(false)
const error = ref<string | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const firstField = ref<HTMLInputElement | null>(null)
const titleId = 'campaign-note-title'

useModalA11y({
  isOpen: () => props.open,
  dialogEl,
  firstField: firstField as Ref<HTMLElement | null>,
  onClose: () => emit('close'),
  onOpen: () => {
    day.value = props.defaultDay
    title.value = ''
    note.value = ''
    onlyThis.value = true
    error.value = null
  },
})

const dayError = computed(() => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day.value)) return 'Choose the day it happened.'
  if (day.value < props.range.from || day.value > props.range.to)
    return `Choose a day on the chart, from ${formatDay(props.range.from)} to ${formatDay(props.range.to)}.`
  return null
})
const canSubmit = computed(() => !saving.value && !dayError.value && title.value.trim().length > 0)

async function save() {
  if (!canSubmit.value) return
  saving.value = true
  error.value = null
  try {
    const saved = await $fetch<CampaignAnnotation>('/api/v1/finops/annotations', {
      method: 'POST',
      body: { day: day.value, title: title.value.trim(), note: note.value.trim() || undefined, campaignId: onlyThis.value ? props.campaignId : null },
    })
    emit('saved', saved)
  } catch (e: unknown) {
    error.value = mutationErrorDetail(e, 'The note was not saved.', 'The note may not have been saved. Reload the page to check before adding it again.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4 print:hidden" data-testid="campaign-note-dialog" @click.self="emit('close')">
    <div ref="dialogEl" class="w-full max-w-md bg-white rounded-xl shadow-xl" role="dialog" aria-modal="true" :aria-labelledby="titleId">
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div>
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony m-0">What else changed</p>
          <h2 :id="titleId" class="text-lg font-bold text-carbon mt-0.5 mb-0">Add a note</h2>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="campaign-note-close" @click="emit('close')">Close</UiButton>
      </div>
      <form class="px-6 py-4" @submit.prevent="save">
        <p class="text-[12px] text-carbon-2 mt-0 mb-3">A note is drawn on the chart as a dotted line, so anyone reading the result knows what else happened that day.</p>

        <label for="cn-day" class="text-[12px] font-semibold text-carbon">Day (UTC)</label>
        <input
          id="cn-day"
          ref="firstField"
          v-model="day"
          type="date"
          :min="range.from"
          :max="range.to"
          required
          :aria-invalid="!!dayError"
          aria-describedby="cn-day-error"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="campaign-note-day"
        >
        <p id="cn-day-error" class="text-xs text-rag-red mt-1 mb-3 min-h-4">{{ day ? dayError : '' }}</p>

        <label for="cn-title" class="text-[12px] font-semibold text-carbon">Title</label>
        <input
          id="cn-title"
          v-model="title"
          type="text"
          :maxlength="ANNOTATION_TITLE_MAX"
          required
          placeholder="Claude Opus price change"
          class="mt-1 mb-3 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="campaign-note-title-input"
        >

        <label for="cn-note" class="text-[12px] font-semibold text-carbon">Note <span class="font-normal text-carbon-2">(optional)</span></label>
        <textarea
          id="cn-note"
          v-model="note"
          rows="3"
          :maxlength="ANNOTATION_NOTE_MAX"
          class="mt-1 mb-3 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="campaign-note-text"
        />

        <label class="flex items-start gap-2 text-sm text-carbon">
          <input v-model="onlyThis" type="checkbox" class="mt-1" data-testid="campaign-note-only-this">
          <span>Only this campaign<span class="block text-xs text-carbon-2">Untick to show it on every campaign whose chart holds the day.</span></span>
        </label>

        <p v-if="error" class="text-xs text-rag-red mt-3" role="alert" data-testid="campaign-note-error">{{ error }}</p>

        <div class="flex justify-end gap-2 mt-5">
          <UiButton kind="ghost" data-testid="campaign-note-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" type="submit" :disabled="!canSubmit" data-testid="campaign-note-save">{{ saving ? 'Saving…' : 'Add note' }}</UiButton>
        </div>
      </form>
    </div>
  </div>
</template>
