<script setup lang="ts">
import { computed } from 'vue'
import { MEASURE_LABELS, type CampaignMeasure, type CheckpointResult } from '#shared/finops/campaigns'
import {
  AHEAD_NOTE,
  EARLY_NOTE,
  avoidedText,
  beforeAfterText,
  checkpointHeadline,
  peopleChangedText,
} from '../../utils/finops-campaign'

const props = defineProps<{ checkpoint: CheckpointResult; measure: CampaignMeasure; audience: string; reference: string | null }>()

const cp = computed(() => props.checkpoint)
const saving = computed(() => (cp.value.avoidedUsdPerMonth ?? 0) > 0)
</script>

<template>
  <section
    class="rounded-xl px-5 py-3 print:break-inside-avoid"
    :class="cp.reached ? 'bg-white border border-calm-2 border-t-[3px] border-t-brand-harmony shadow-[var(--shadow-card)]' : 'border border-dashed border-calm bg-white/60'"
    :aria-labelledby="`checkpoint-${cp.day}-title`"
    :data-testid="`campaign-checkpoint-${cp.day}`"
  >
    <div class="flex items-start justify-between gap-3">
      <h3 :id="`checkpoint-${cp.day}-title`" class="text-base font-bold text-carbon m-0">
        Day {{ cp.day }}<small class="ml-2 text-sm font-medium text-carbon-2">{{ checkpointHeadline(cp) }}</small>
      </h3>
      <div class="flex gap-1.5 shrink-0">
        <span v-if="cp.reached && cp.targetMet !== null" class="text-xs font-bold rounded-md px-2 py-0.5" :class="cp.targetMet ? 'bg-rag-green/10 text-rag-green' : 'bg-calm-2 text-carbon-2'" data-testid="campaign-checkpoint-target">
          {{ cp.targetMet ? 'Target met' : 'Target not met' }}
        </span>
        <span class="text-xs font-bold rounded-md px-2 py-0.5" :class="cp.reached ? 'bg-rag-green/10 text-rag-green' : 'bg-calm-2 text-carbon-2'">
          {{ cp.reached ? 'Reached' : 'Ahead' }}
        </span>
      </div>
    </div>

    <p v-if="!cp.reached" class="text-sm text-carbon-2 m-0 mt-2">{{ AHEAD_NOTE }}</p>

    <template v-else>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-3 mt-1">
        <div>
          <p class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2 m-0">{{ MEASURE_LABELS[measure] }}</p>
          <template v-if="cp.primary">
            <p class="text-xl font-bold text-brand-harmony m-0 tabular-nums" data-testid="campaign-checkpoint-audience">{{ audience }} {{ beforeAfterText(cp.primary.measure, cp.primary.audience) }}</p>
            <p v-if="cp.primary.rest && reference" class="text-sm text-carbon-2 m-0 tabular-nums">{{ reference }} {{ beforeAfterText(cp.primary.measure, cp.primary.rest) }}</p>
          </template>
          <p v-else class="text-sm text-carbon-2 m-0">No usage to measure in the window.</p>
        </div>
        <div>
          <p class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2 m-0">In dollars and people</p>
          <p class="m-0 tabular-nums" :class="saving ? 'text-xl font-bold text-rag-green' : 'text-sm text-carbon-2'" data-testid="campaign-checkpoint-avoided">{{ avoidedText(cp) }}</p>
          <p v-if="cp.peopleChanged" class="text-sm font-semibold text-carbon m-0" data-testid="campaign-checkpoint-people">{{ peopleChangedText(cp.peopleChanged) }}</p>
        </div>
      </div>
    </template>
    <p v-if="cp.early" class="mt-2 pt-2 border-t border-calm-2 text-sm font-semibold text-rag-amber m-0" data-testid="campaign-checkpoint-early">{{ EARLY_NOTE }}</p>
  </section>
</template>
