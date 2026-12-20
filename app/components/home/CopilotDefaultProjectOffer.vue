<script setup lang="ts">
import { computed, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import type { CopilotDefaultProject } from '#shared/projects/repo-group'
import type { MyProjectOption } from '../../composables/useMyProjects'
import { apiErrorDetail } from '../../composables/useApiError'

// why(invariant): Copilot's billing names a repository per organisation, never per person, so a Copilot day with no repo has no project of its own; this offers the one setting that places them, and says plainly that it is a guess the person chose.
const props = defineProps<{
  projects: MyProjectOption[]
  current: CopilotDefaultProject | null
  copilotDays: number
}>()
const emit = defineEmits<{ changed: [] }>()

const chosen = ref('')
const busy = ref(false)
const error = ref<string | null>(null)

const pick = computed(() => chosen.value || props.projects[0]?.id || '')
const selected = computed({
  get: () => pick.value,
  set: (id: string) => {
    chosen.value = id
  },
})
const pickedProject = computed(() => props.projects.find((p) => p.id === pick.value) ?? null)
const shown = computed(
  () =>
    props.copilotDays > 0 &&
    props.projects.length > 0 &&
    props.current !== null &&
    props.current.project === null,
)

async function save() {
  if (!pick.value || busy.value) return
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/me/copilot-default-project', {
      method: 'PUT',
      body: { project_id: pick.value },
    })
    emit('changed')
  } catch (err) {
    error.value = apiErrorDetail(err, 'Could not set the default Copilot project.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    v-if="shown"
    class="mb-3 rounded-lg border border-calm-2 bg-calm-1 px-4 py-3"
    data-testid="copilot-default-offer"
  >
    <p class="text-sm font-semibold text-carbon">
      {{ copilotDays }} Copilot {{ copilotDays === 1 ? 'day' : 'days' }} with no repo
    </p>
    <div class="mt-2 flex flex-wrap items-end gap-2">
      <label class="text-[11px] text-carbon-3">
        Project
        <select
          v-model="selected"
          class="block mt-0.5 px-2 py-1.5 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="copilot-default-project-select"
        >
          <option v-for="p in projects" :key="p.id" :value="p.id">
            {{ p.display_name }} ({{ p.code }})
          </option>
        </select>
      </label>
      <UiButton
        kind="primary"
        size="sm"
        :disabled="busy || !pick"
        data-testid="copilot-default-save"
        @click="save"
      >
        Use {{ pickedProject?.display_name ?? 'this project' }} for my Copilot days with no repo
      </UiButton>
    </div>
    <p class="text-xs text-carbon-2 mt-1">
      These days are then marked "default project", so it is clear they were placed by this setting.
      You can change or clear it in My account.
    </p>
    <p
      v-if="error"
      class="text-xs text-rag-red mt-2"
      role="alert"
      data-testid="copilot-default-error"
    >
      {{ error }}
    </p>
  </div>
</template>
