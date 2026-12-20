<script setup lang="ts">
import { computed, ref } from 'vue'
import { consola } from 'consola'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { USE_CASE_LABEL_MAX } from '#shared/work/stretch'

export interface UseCaseRow {
  id: string
  region_id: string | null
  label: string
  is_standard: boolean
  sort_order: number
  is_active: boolean
  scope: 'global' | 'region'
}

const props = defineProps<{
  activityId: string
  activityLabel: string
  useCases: UseCaseRow[]
  regionId: string
  canEditStandard: boolean
}>()

const emit = defineEmits<{ changed: []; flash: [kind: 'ok' | 'err', message: string] }>()

const base = computed(() => `/api/v1/admin/activity-types/${props.activityId}/use-cases`)
const canEdit = (u: UseCaseRow) => props.canEditStandard || u.scope === 'region'

const problem = ref('')
const busy = ref<Set<string>>(new Set())
function markBusy(id: string, on: boolean) {
  const next = new Set(busy.value)
  if (on) next.add(id)
  else next.delete(id)
  busy.value = next
}

const newLabel = ref('')
const adding = ref(false)
async function add() {
  const label = newLabel.value.trim()
  if (!label || !props.regionId) return
  adding.value = true
  problem.value = ''
  try {
    await $fetch(base.value, { method: 'POST', body: { region_id: props.regionId, label } })
    newLabel.value = ''
    emit('flash', 'ok', `Added the use case '${label}' under ${props.activityLabel}.`)
    emit('changed')
  } catch (err) {
    problem.value = apiErrorDetail(err, 'Add refused.')
    consola.warn('use case add failed', err)
  } finally {
    adding.value = false
  }
}

const editingId = ref<string | null>(null)
const editLabel = ref('')
function startEdit(u: UseCaseRow) {
  editingId.value = u.id
  editLabel.value = u.label
  problem.value = ''
}
function cancelEdit() {
  editingId.value = null
  editLabel.value = ''
}

async function patch(u: UseCaseRow, body: Record<string, unknown>, ok: string) {
  markBusy(u.id, true)
  problem.value = ''
  try {
    await $fetch(`${base.value}/${u.id}`, { method: 'PATCH', body })
    emit('flash', 'ok', ok)
    emit('changed')
    return true
  } catch (err) {
    problem.value = apiErrorDetail(err, 'Change refused.')
    consola.warn('use case change failed', err)
    return false
  } finally {
    markBusy(u.id, false)
  }
}

async function saveEdit(u: UseCaseRow) {
  const label = editLabel.value.trim()
  if (!label || label === u.label) {
    cancelEdit()
    return
  }
  if (await patch(u, { label }, `Renamed to '${label}'.`)) cancelEdit()
}

function toggle(u: UseCaseRow) {
  const next = !u.is_active
  return patch(u, { is_active: next }, next ? `Reactivated '${u.label}'.` : `Deactivated '${u.label}'. It is hidden from the picker.`)
}

const summary = computed(() => {
  const n = props.useCases.length
  return n === 0 ? 'Use cases (none yet)' : `Use cases (${n})`
})
</script>

<template>
  <details class="text-sm" :data-testid="`use-cases-${activityId}`">
    <summary class="cursor-pointer font-semibold text-carbon-2 focus-visible:outline-2 focus-visible:outline-brand-harmony">
      {{ summary }}
    </summary>
    <div class="mt-2 pl-4">
      <p v-if="useCases.length === 0" class="text-xs text-carbon-3 italic mb-2" :data-testid="`use-cases-empty-${activityId}`">
        No use cases under {{ activityLabel }} yet. Add one below and it appears in the picker for this region.
      </p>
      <ul v-else class="divide-y divide-calm-2 mb-2">
        <li
          v-for="u in useCases"
          :key="u.id"
          class="py-1.5 flex flex-wrap items-center gap-2"
          :class="{ 'opacity-60': !u.is_active }"
          :data-testid="`use-case-row-${u.id}`"
        >
          <template v-if="editingId === u.id">
            <label class="sr-only" :for="`use-case-edit-${u.id}`">New name for the use case {{ u.label }}</label>
            <input
              :id="`use-case-edit-${u.id}`"
              v-model="editLabel"
              type="text"
              :maxlength="USE_CASE_LABEL_MAX"
              class="px-2 py-1 text-sm border border-brand-harmony rounded-md"
              :data-testid="`use-case-edit-input-${u.id}`"
              @keyup.enter="saveEdit(u)"
              @keyup.esc="cancelEdit()"
            >
            <UiButton kind="primary" size="sm" :disabled="busy.has(u.id)" :data-testid="`use-case-edit-save-${u.id}`" @click="saveEdit(u)">
              Save
            </UiButton>
            <UiButton kind="ghost" size="sm" :data-testid="`use-case-edit-cancel-${u.id}`" @click="cancelEdit()">Cancel</UiButton>
          </template>
          <template v-else>
            <span class="text-carbon font-medium">{{ u.label }}</span>
            <UiBadge v-if="u.is_standard" kind="vision">Standard</UiBadge>
            <UiBadge v-if="!u.is_active" kind="neutral">Inactive</UiBadge>
            <span class="flex-1" />
            <template v-if="canEdit(u)">
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="busy.has(u.id)"
                :aria-label="`Rename the use case ${u.label}`"
                :data-testid="`use-case-rename-${u.id}`"
                @click="startEdit(u)"
              >Rename</UiButton>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="busy.has(u.id)"
                :aria-label="`${u.is_active ? 'Deactivate' : 'Reactivate'} the use case ${u.label}`"
                :data-testid="`use-case-toggle-${u.id}`"
                @click="toggle(u)"
              >{{ u.is_active ? 'Deactivate' : 'Reactivate' }}</UiButton>
            </template>
            <span
              v-else
              class="text-[11px] text-carbon-3 italic"
              :data-testid="`use-case-readonly-${u.id}`"
            >read-only</span>
          </template>
        </li>
      </ul>
      <form class="flex flex-wrap items-end gap-2" :data-testid="`use-case-add-form-${activityId}`" @submit.prevent="add">
        <div>
          <label class="block text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-1" :for="`use-case-new-${activityId}`">
            New use case under {{ activityLabel }}
          </label>
          <input
            :id="`use-case-new-${activityId}`"
            v-model="newLabel"
            type="text"
            :maxlength="USE_CASE_LABEL_MAX"
            placeholder="e.g. migration"
            class="px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony min-w-[220px]"
            :data-testid="`use-case-new-label-${activityId}`"
          >
        </div>
        <UiButton kind="secondary" size="sm" type="submit" :disabled="adding || !newLabel.trim()" :data-testid="`use-case-add-${activityId}`">
          {{ adding ? 'Adding…' : '+ Add use case' }}
        </UiButton>
      </form>
      <p v-if="problem" class="text-xs text-rag-red mt-1" role="alert" :data-testid="`use-case-problem-${activityId}`">{{ problem }}</p>
    </div>
  </details>
</template>
