<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CampaignAnnotation, DayRange } from '#shared/finops/campaigns'
import { mutationErrorDetail } from '../../composables/useApiError'
import { formatDay, formatDayShort } from '../../utils/finops-format'

const props = defineProps<{ annotations: CampaignAnnotation[]; range: DayRange; canEdit: boolean }>()
const emit = defineEmits<{ add: []; removed: [] }>()

const confirmId = ref<string | null>(null)
const removing = ref(false)
const error = ref<string | null>(null)
const notes = computed(() =>
  props.annotations
    .filter((a) => a.day >= props.range.from && a.day <= props.range.to)
    .sort((p, q) => (p.day < q.day ? -1 : p.day > q.day ? 1 : 0)),
)

async function remove(id: string) {
  removing.value = true
  error.value = null
  try {
    await $fetch(`/api/v1/finops/annotations/${encodeURIComponent(id)}`, { method: 'DELETE' })
    confirmId.value = null
    emit('removed')
  } catch (e: unknown) {
    error.value = mutationErrorDetail(e, 'The note was not removed.', 'The note may not have been removed. Reload the page to check.')
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <UiCard class="!px-5 !py-4 border-t-[3px] !border-t-rag-amber" data-testid="campaign-notes">
    <h2 class="text-base font-bold text-carbon m-0 mb-2">What else changed in this window</h2>
    <p v-if="!notes.length" class="text-sm text-carbon-2 m-0" data-testid="campaign-notes-empty">
      Nothing noted yet. Add a note for anything that could move the figures, such as a price change or a new model.
    </p>
    <ul v-else class="list-none m-0 p-0 space-y-3">
      <li v-for="n in notes" :key="n.id" class="flex gap-2.5" data-testid="campaign-note">
        <span class="self-start whitespace-nowrap text-xs font-bold rounded-md px-2 py-0.5 bg-rag-amber/10 text-rag-amber">{{ formatDayShort(n.day) }}</span>
        <div class="min-w-0 flex-1">
          <p class="font-bold text-carbon m-0 break-words">{{ n.title }}</p>
          <p v-if="n.note" class="text-sm text-carbon-2 m-0 break-words">{{ n.note }}</p>
          <p class="text-xs text-carbon-2 m-0">
            {{ n.campaignId ? 'This campaign' : 'Every campaign on this day' }}, by {{ n.createdBy.name }}
          </p>
          <div v-if="canEdit" class="print:hidden mt-1 text-xs">
            <template v-if="confirmId === n.id">
              <span class="text-carbon-2">Remove this note from the chart?</span>
              <button type="button" class="ml-2 font-bold text-rag-red underline" :disabled="removing" data-testid="campaign-note-remove-confirm" @click="remove(n.id)">Remove</button>
              <button type="button" class="ml-2 font-bold text-carbon-2 underline" data-testid="campaign-note-remove-cancel" @click="confirmId = null">Keep</button>
            </template>
            <button v-else type="button" class="text-carbon-2 underline hover:text-carbon" :aria-label="`Remove the note ${n.title}, ${formatDay(n.day)}`" data-testid="campaign-note-remove" @click="confirmId = n.id">Remove</button>
          </div>
        </div>
      </li>
    </ul>
    <p v-if="error" class="text-xs text-rag-red mt-2 mb-0" role="alert">{{ error }}</p>
    <button v-if="canEdit" type="button" class="mt-3 font-bold text-brand-harmony underline print:hidden focus-visible:outline-2 focus-visible:outline-brand-harmony" data-testid="campaign-notes-add" @click="emit('add')">Add a note</button>
  </UiCard>
</template>
