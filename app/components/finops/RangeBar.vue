<script setup lang="ts">
import { computed } from 'vue'
import type { UsdRange } from '#shared/finops/levers'

const props = defineProps<{ range: UsdRange | null; max: number }>()

const lowPct = computed(() => (props.range && props.max > 0 ? (props.range.low / props.max) * 100 : 0))
const highPct = computed(() => (props.range && props.max > 0 ? (props.range.high / props.max) * 100 : 0))
</script>

<template>
  <div class="relative h-2.5 w-full min-w-24 rounded-full bg-calm-1" aria-hidden="true">
    <div class="absolute inset-y-0 left-0 rounded-full bg-brand-harmony/25" :style="{ width: `${highPct}%` }" />
    <div class="absolute inset-y-0 left-0 rounded-full bg-brand-harmony" :style="{ width: `${lowPct}%` }" />
  </div>
</template>
