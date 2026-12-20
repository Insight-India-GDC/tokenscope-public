<script setup lang="ts">
import { computed } from 'vue'
import { MEASURE_LABELS, campaignWindows, type CampaignClock, type CampaignResult, type CampaignSummary } from '#shared/finops/campaigns'
import { formatDay } from '../../utils/finops-format'
import {
  AUDIENCE_KIND_LABEL,
  NO_REFERENCE_SMALL,
  NO_REFERENCE_WHOLE_ORG,
  PROJECT_AUDIENCE_NOTE,
  decisionText,
  peopleWord,
  progressText,
  targetText,
} from '../../utils/finops-campaign'

const props = defineProps<{ campaign: CampaignSummary; result: CampaignResult | null; clock: CampaignClock }>()

const measures = computed(() => [props.campaign.measure, ...(props.campaign.secondMeasure ? [props.campaign.secondMeasure] : [])])
const dayIndex = computed(() => campaignWindows(props.campaign.startDay, props.clock.settledThrough).dayIndex)
const noReference = computed(() => (props.campaign.audience.kind === 'organisation' ? NO_REFERENCE_WHOLE_ORG : NO_REFERENCE_SMALL))
</script>

<template>
  <UiCard flush data-testid="campaign-facts">
    <dl class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_1.25fr] gap-y-3 py-3 m-0">
      <div class="px-5">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Started</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-started">
          {{ formatDay(campaign.startDay) }}
          <span class="font-medium text-carbon-2">{{ progressText(dayIndex, campaign.startDay) }}</span>
        </dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Owner</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-owner">{{ campaign.owner.name }}</dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Audience</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-audience">
          <template v-if="result">
            {{ result.audience.name }}
            <span class="font-medium text-carbon-2">{{ peopleWord(result.audience.members) }}</span>
          </template>
          <template v-else>{{ AUDIENCE_KIND_LABEL[campaign.audience.kind] }}</template>
          <span v-if="campaign.audience.kind === 'project'" class="block text-xs font-medium text-carbon-2" data-testid="campaign-project-note">
            Counts {{ PROJECT_AUDIENCE_NOTE }}
          </span>
        </dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Reference</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-reference">
          <template v-if="result?.reference">
            {{ result.reference.name }}
            <span class="font-medium text-carbon-2">{{ peopleWord(result.reference.members) }}</span>
          </template>
          <span v-else-if="result" class="font-medium text-carbon-2" data-testid="campaign-no-reference">{{ noReference }}</span>
          <span v-else class="font-medium text-carbon-2" data-testid="campaign-reference-unknown">Not known</span>
        </dd>
      </div>
      <div class="px-5">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Lever</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon">{{ campaign.lever }} {{ campaign.leverName }}</dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Target</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-target">{{ targetText(campaign.measure, campaign.target) }}</dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Decision</dt>
        <dd class="m-0 mt-0.5 font-bold text-carbon" data-testid="campaign-fact-decision">{{ decisionText(campaign) }}</dd>
      </div>
      <div class="px-5 xl:border-l border-calm-2">
        <dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Measures</dt>
        <dd v-for="m in measures" :key="m" class="m-0 mt-0.5 font-bold text-carbon">{{ MEASURE_LABELS[m] }}</dd>
      </div>
    </dl>
  </UiCard>
</template>
