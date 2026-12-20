<script setup lang="ts">
import { CODEX_LABEL } from '#shared/usage/openai-surface'
import UiBadge from './Badge.vue'

const props = defineProps<{
  tool: 'CC' | 'Cop' | 'CL' | 'Claude Code' | 'Copilot CLI' | 'CopAgent' | 'Codex' | 'Mixed'
}>()

type Variant = { label: string; kind: 'harmony' | 'vision' | 'zeal' | 'neutral' | 'openai' }
const map: Record<typeof props.tool, Variant> = {
  CC: { label: 'Claude Code', kind: 'harmony' },
  Cop: { label: 'Copilot CLI', kind: 'vision' },
  CL: { label: 'Untagged', kind: 'neutral' },
  'Claude Code': { label: 'Claude Code', kind: 'harmony' },
  'Copilot CLI': { label: 'Copilot CLI', kind: 'vision' },
  CopAgent: { label: 'Copilot coding agent', kind: 'vision' },
  Codex: { label: CODEX_LABEL, kind: 'openai' },
  Mixed: { label: 'Mixed', kind: 'zeal' },
}

const entry: Variant = map[props.tool]
</script>

<template>
  <UiBadge :kind="entry.kind">{{ entry.label }}</UiBadge>
</template>
