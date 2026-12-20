<script setup lang="ts">
import UiCard from '../ui/Card.vue'
import UiBadge from '../ui/Badge.vue'
import { healthMeets, percentLabel } from '#shared/classification/copy'
import { CLASSIFICATION_TOOL_LABEL, type ClassificationHealth } from '#shared/classification/rules'

defineProps<{ health: ClassificationHealth }>()
</script>

<template>
  <UiCard data-testid="classification-health">
    <h2 class="text-lg font-bold text-carbon">Is it working?</h2>
    <p class="text-[12px] text-carbon-3 mt-1 mb-4">
      The last 30 settled days ({{ health.from }} to {{ health.through }}, UTC), per tool, as shares
      of that tool's spend. Targets: {{ Math.round(health.targets.placed * 100) }}% with a project,
      {{ Math.round(health.targets.classified * 100) }}% with an activity.
    </p>
    <table class="w-full text-sm">
      <thead>
        <tr class="text-left text-[11px] uppercase tracking-wide text-carbon-3">
          <th scope="col" class="py-1 pr-4 font-bold">Tool</th>
          <th scope="col" class="py-1 pr-4 font-bold">With a project</th>
          <th scope="col" class="py-1 pr-4 font-bold">With an activity</th>
          <th scope="col" class="py-1 font-bold">Dropped as too late</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="row in health.tools"
          :key="row.tool"
          class="border-t border-calm-2"
          :data-testid="`classification-health-${row.tool}`"
        >
          <th scope="row" class="py-2 pr-4 text-left font-semibold text-carbon">
            {{ CLASSIFICATION_TOOL_LABEL[row.tool] }}
          </th>
          <template v-if="row.spend_usd > 0">
            <td class="py-2 pr-4" :data-testid="`classification-health-${row.tool}-placed`">
              {{ percentLabel(row.placed_share) }}
              <UiBadge :kind="healthMeets(row, health.targets).placed ? 'rag-green' : 'rag-amber'">
                {{ healthMeets(row, health.targets).placed ? 'On target' : 'Below target' }}
              </UiBadge>
            </td>
            <td class="py-2 pr-4" :data-testid="`classification-health-${row.tool}-classified`">
              {{ percentLabel(row.classified_share) }}
              <UiBadge
                :kind="healthMeets(row, health.targets).classified ? 'rag-green' : 'rag-amber'"
              >
                {{ healthMeets(row, health.targets).classified ? 'On target' : 'Below target' }}
              </UiBadge>
            </td>
          </template>
          <td
            v-else
            colspan="2"
            class="py-2 pr-4 text-carbon-3"
            :data-testid="`classification-health-${row.tool}-empty`"
          >
            No spend yet
          </td>
          <td class="py-2" :data-testid="`classification-health-${row.tool}-late`">
            {{ row.late_drops }}
          </td>
        </tr>
      </tbody>
    </table>
  </UiCard>
</template>
