<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import UiAuxFetchError from '../ui/AuxFetchError.vue'
import { rateLineTable, type RateCardLinesResponse } from '#shared/admin/rate-card-line-table'

const props = defineProps<{
  cardId: string
  caption: string
}>()

const data = ref<RateCardLinesResponse | null>(null)
const loading = ref(false)
const error = ref<unknown>(null)

async function load() {
  loading.value = true
  error.value = null
  try {
    data.value = await $fetch<RateCardLinesResponse>(`/api/v1/admin/rate-cards/${props.cardId}/lines`)
  } catch (err) {
    error.value = err
  } finally {
    loading.value = false
  }
}
onMounted(load)

const table = computed(() => (data.value ? rateLineTable(data.value.lines) : null))
// why(provider): a model with no line for a unit is priced by the model-less line for that unit, so say so rather than "No line".
const fallbackCells = computed(() => table.value?.rows.find((r) => r.key === '')?.cells ?? [])
</script>

<template>
  <div :data-testid="`rate-card-lines-${cardId}`" :aria-busy="loading">
    <UiAuxFetchError
      :error="error"
      label="this card's lines"
      :testid="`rate-card-lines-error-${cardId}`"
      @retry="load"
    />
    <p v-if="!error && !table" class="text-xs text-carbon-2" role="status">Loading the lines…</p>
    <p
      v-else-if="table && table.rows.length === 0"
      class="text-xs text-carbon-2"
      :data-testid="`rate-card-lines-empty-${cardId}`"
    >
      This card has no lines, so it prices nothing.
    </p>
    <template v-else-if="table">
      <p class="text-xs text-carbon-2 mb-2">
        {{ table.per ? `US dollars per ${table.per}, as stored on the card.` : 'US dollars per the quantity shown, as stored on the card.' }}
        Read only: a price change is a new card.
      </p>
      <table class="text-sm" :data-testid="`rate-card-lines-table-${cardId}`">
        <caption class="sr-only">{{ caption }}</caption>
        <thead>
          <tr class="border-b border-calm-2">
            <th scope="col" class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 pr-6 py-1.5">Model</th>
            <th
              v-for="u in table.units"
              :key="u.key"
              scope="col"
              class="text-right text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 px-4 py-1.5 whitespace-nowrap"
            >
              {{ u.label }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <tr v-for="row in table.rows" :key="row.key" :data-testid="`rate-card-line-row-${row.key || 'any'}`">
            <th scope="row" class="text-left font-normal pr-6 py-1.5 align-top">
              <span class="text-carbon">{{ row.label }}</span> <span v-if="row.modelId" class="block font-mono text-[11px] text-carbon-3">{{ row.modelId }}</span>
            </th>
            <td
              v-for="(cell, i) in row.cells"
              :key="table.units[i]!.key"
              class="text-right font-mono tabular-nums px-4 py-1.5 align-top whitespace-nowrap"
            >
              <template v-if="cell">
                <span class="text-carbon">{{ cell.price }}</span>
                <span v-if="cell.per" class="text-carbon-3"> per {{ cell.per }}</span>
              </template>
              <span v-else class="font-sans text-xs text-carbon-3">{{ row.key !== '' && fallbackCells[i] ? 'Fallback' : 'No line' }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </template>
  </div>
</template>
