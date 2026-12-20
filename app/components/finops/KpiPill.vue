<script setup lang="ts">
import type { KpiTone } from '#shared/finops/levers'
import { TONE_CLASS, TONE_WORD } from '../../utils/finops-format'

defineProps<{ tone: KpiTone | null }>()
</script>

<template>
  <span
    v-if="tone"
    class="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold"
    :class="TONE_CLASS[tone]"
    data-testid="finops-kpi-pill"
  >{{ TONE_WORD[tone] }}</span>
</template>
