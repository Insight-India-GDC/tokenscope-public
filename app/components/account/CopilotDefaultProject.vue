<script setup lang="ts">
import { computed, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import type { CopilotDefaultProject } from '#shared/projects/repo-group'
import { classificationDateLine } from '#shared/classification/copy'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { useMyProjects } from '../../composables/useMyProjects'
import { apiErrorDetail } from '../../composables/useApiError'

// why(invariant): the setting is shown, and offered for change, only once it has been read: a failed read is said as such, never as "None set".
const {
  data: current,
  error: loadError,
  refresh,
} = useLazyFetch<CopilotDefaultProject | null>('/api/v1/me/copilot-default-project', {
  default: () => null,
  server: false,
})
const { data: mine } = useMyProjects()
const projects = computed(() => mine.value?.projects ?? [])

const { timeZone } = useViewerZone()
const pendingLine = computed(() =>
  current.value?.turns_on
    ? classificationDateLine(current.value.turns_on, (d) => fmtInstant(d.toISOString(), timeZone.value))
    : null,
)

const chosen = ref('')
const busy = ref(false)
const error = ref<string | null>(null)

async function write(projectId: string | null) {
  if (busy.value) return
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/me/copilot-default-project', {
      method: 'PUT',
      body: { project_id: projectId },
    })
    chosen.value = ''
    await refresh()
  } catch (err) {
    error.value = apiErrorDetail(err, 'Could not change the default Copilot project.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="copilot-default-project">
    <h3 class="text-sm font-bold text-carbon">Default Copilot project</h3>
    <p class="text-xs text-carbon-2 mt-1 max-w-[640px]">
      Copilot's bill names repositories per organisation, not per person, so a Copilot day with no
      repo has no project of its own. Set a project here and those days are placed on it, marked
      "default project". It follows your membership: if you leave the project, the days wait for you
      again.
    </p>
    <p
      v-if="loadError"
      class="text-sm text-carbon-2 mt-2"
      role="alert"
      data-testid="copilot-default-load-error"
    >
      Could not read your default Copilot project.
      <button type="button" class="underline" data-testid="copilot-default-retry" @click="refresh()">
        Try again
      </button>
    </p>
    <p v-else-if="!current" class="text-sm text-carbon-2 mt-2" data-testid="copilot-default-loading">
      Loading…
    </p>
    <p
      v-else-if="current.available === false"
      class="text-sm text-carbon-2 mt-2"
      data-testid="copilot-default-off"
    >
      <template v-if="pendingLine">
        {{ pendingLine }}. From then on you can set a default Copilot project here.
      </template>
      <template v-else>
        Your organisation has auto-classification switched off, so a default Copilot project is not
        used.
      </template>
    </p>
    <template v-else>
      <p
        v-if="current.project"
        class="text-sm text-carbon mt-2"
        data-testid="copilot-default-current"
      >
        Now: <strong>{{ current.project.name }}</strong> ({{ current.project.code }})
      </p>
      <p v-else class="text-sm text-carbon-2 mt-2" data-testid="copilot-default-none">None set.</p>
      <div class="mt-2 flex flex-wrap items-end gap-2">
        <label class="text-[11px] text-carbon-3">
          {{ current.project ? 'Change to' : 'Project' }}
          <select
            v-model="chosen"
            class="block mt-0.5 px-2 py-1.5 text-sm border border-calm-2 rounded-md bg-white"
            data-testid="copilot-default-select"
          >
            <option value="" disabled>Choose a project</option>
            <option v-for="p in projects" :key="p.id" :value="p.id">
              {{ p.display_name }} ({{ p.code }})
            </option>
          </select>
        </label>
        <UiButton
          kind="primary"
          size="sm"
          :disabled="busy || !chosen"
          data-testid="copilot-default-set"
          @click="write(chosen)"
          >Save</UiButton
        >
        <UiButton
          v-if="current.project"
          kind="ghost"
          size="sm"
          :disabled="busy"
          data-testid="copilot-default-clear"
          @click="write(null)"
          >Clear</UiButton
        >
      </div>
    </template>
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
