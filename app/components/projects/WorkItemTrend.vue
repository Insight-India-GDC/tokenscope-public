<script setup lang="ts">
import { computed } from 'vue'
import type { WorkItemWeek } from '#shared/work/report'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'

const props = defineProps<{ weeks: WorkItemWeek[] }>()

const max = computed(() => Math.max(0, ...props.weeks.map((w) => Number(w.cost_usd))))
const bars = computed(() =>
  props.weeks.map((w) => ({
    ...w,
    // why(invariant): a day-bucket label never converts, so a week is named by its Monday as the UTC day it is.
    label: `Week of ${fmtUtcDay(w.week)}`,
    pct: max.value > 0 ? Math.max(2, (Number(w.cost_usd) / max.value) * 100) : 0,
  })),
)
</script>

<template>
  <div data-testid="work-item-trend">
    <ol class="list-none p-0 m-0 flex items-end gap-2 h-[90px]" aria-label="Weekly spend on this work item">
      <li
        v-for="b in bars"
        :key="b.week"
        class="flex-1 min-w-0 h-full flex items-end"
        :data-week="b.week"
        :data-partial="b.partial ? 'true' : 'false'"
      >
        <span
          class="block w-full rounded-t-sm"
          :class="b.partial ? 'border border-dashed border-brand-harmony opacity-50' : 'bg-brand-harmony'"
          :style="{ height: `${b.pct}%` }"
          :title="`${b.label}: ${fmtUsd(b.cost_usd)}${b.partial ? ' so far' : ''}`"
          role="img"
          :aria-label="`${b.label}: ${fmtUsd(b.cost_usd)}${b.partial ? ', still filling' : ''}`"
        />
      </li>
    </ol>
    <div class="flex gap-2 mt-1 text-[11px] text-carbon-3">
      <span v-for="b in bars" :key="b.week" class="flex-1 min-w-0 text-center truncate">{{ fmtUtcDay(b.week) }}</span>
    </div>
    <p v-if="bars.some((b) => b.partial)" class="text-[11px] text-carbon-3 mt-1" data-testid="work-item-trend-partial">
      The dashed week is still filling. Today is left out until it settles.
    </p>
  </div>
</template>
