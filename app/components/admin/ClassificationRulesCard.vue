<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { ruleSentence } from '#shared/classification/copy'
import {
  CLASSIFICATION_FIELDS,
  CLASSIFICATION_FIELD_LABEL,
  CLASSIFICATION_MATCH_LABEL,
  CLASSIFICATION_MATCH_TYPES,
  patternProblem,
  type ClassificationField,
  type ClassificationMatchType,
  type ClassificationRuleRow,
} from '#shared/classification/rules'

export interface ClassificationVocabularyItem {
  label: string
  use_cases: string[]
}

const props = defineProps<{
  rules: ClassificationRuleRow[]
  limit: number
  vocabulary: ClassificationVocabularyItem[]
}>()
const emit = defineEmits<{ changed: [] }>()

interface Draft {
  field: ClassificationField
  match_type: ClassificationMatchType
  pattern: string
  activity: string
  use_case: string
}

const blank = (): Draft => ({
  field: 'path',
  match_type: 'glob',
  pattern: '',
  activity: '',
  use_case: '',
})
const draft = ref<Draft>(blank())
const editingId = ref<string | null>(null)
const confirmingId = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)

const useCases = computed(
  () => props.vocabulary.find((v) => v.label === draft.value.activity)?.use_cases ?? [],
)
const problem = computed(() =>
  draft.value.pattern === '' ? null : patternProblem(draft.value.match_type, draft.value.pattern),
)
const complete = computed(
  () => draft.value.pattern.trim() !== '' && draft.value.activity !== '' && problem.value === null,
)
const full = computed(() => editingId.value === null && props.rules.length >= props.limit)

function pickActivity() {
  if (!useCases.value.includes(draft.value.use_case)) draft.value.use_case = ''
}

function edit(r: ClassificationRuleRow) {
  editingId.value = r.id
  draft.value = {
    field: r.field,
    match_type: r.match_type,
    pattern: r.pattern,
    activity: r.activity,
    use_case: r.use_case ?? '',
  }
  error.value = null
}

function cancel() {
  editingId.value = null
  draft.value = blank()
  error.value = null
}

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = null
  try {
    await fn()
    emit('changed')
    return true
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Save failed')
    return false
  } finally {
    busy.value = false
  }
}

async function save() {
  if (!complete.value || busy.value) return
  const body = {
    ...draft.value,
    use_case: draft.value.use_case === '' ? null : draft.value.use_case,
  }
  const ok = await run(() =>
    editingId.value
      ? $fetch<unknown>(`/api/v1/admin/classification/rules/${editingId.value}`, {
          method: 'PATCH',
          body,
        })
      : $fetch<unknown>('/api/v1/admin/classification/rules', { method: 'POST', body }),
  )
  if (ok) cancel()
}

async function remove(id: string) {
  confirmingId.value = null
  if (editingId.value === id) cancel()
  await run(() => $fetch<unknown>(`/api/v1/admin/classification/rules/${id}`, { method: 'DELETE' }))
}

async function move(index: number, by: -1 | 1) {
  const ids = props.rules.map((r) => r.id)
  const target = index + by
  if (target < 0 || target >= ids.length) return
  ;[ids[index], ids[target]] = [ids[target]!, ids[index]!]
  await run(() =>
    $fetch<unknown>('/api/v1/admin/classification/rules/order', { method: 'PUT', body: { ids } }),
  )
}
</script>

<template>
  <UiCard data-testid="classification-rules">
    <h2 class="text-lg font-bold text-carbon">Your own rules</h2>
    <p class="text-[12px] text-carbon-3 mt-1 mb-4 leading-relaxed">
      Extra rules that map work to an activity your region already uses. They run before the
      built-in rules, top to bottom, and the first match wins. A rule is an exact text, a prefix or
      a glob: <span class="font-mono">*</span> is any text within one folder or word,
      <span class="font-mono">**</span> is any text including slashes,
      <span class="font-mono">?</span> is one character. Regular expressions are refused. Up to
      {{ limit }} rules.
    </p>

    <ol
      v-if="rules.length"
      class="mb-4 border border-calm-2 rounded-md divide-y divide-calm-2"
      data-testid="classification-rule-list"
    >
      <li
        v-for="(r, i) in rules"
        :key="r.id"
        class="flex items-center gap-3 px-3 py-2"
        :data-testid="`classification-rule-${r.id}`"
      >
        <div class="min-w-0 flex-1 text-sm text-carbon break-words">{{ ruleSentence(r) }}</div>
        <div class="flex shrink-0 gap-1">
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy || i === 0"
            :aria-label="`Move rule ${i + 1} up`"
            @click="move(i, -1)"
            >Up</UiButton
          >
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy || i === rules.length - 1"
            :aria-label="`Move rule ${i + 1} down`"
            @click="move(i, 1)"
            >Down</UiButton
          >
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy"
            :aria-label="`Edit rule ${i + 1}`"
            @click="edit(r)"
            >Edit</UiButton
          >
          <UiButton
            v-if="confirmingId !== r.id"
            kind="ghost"
            size="sm"
            :disabled="busy"
            :aria-label="`Delete rule ${i + 1}`"
            @click="confirmingId = r.id"
            >Delete</UiButton
          >
          <UiButton
            v-else
            kind="cta"
            size="sm"
            :disabled="busy"
            :aria-label="`Confirm deleting rule ${i + 1}`"
            data-testid="classification-rule-delete-confirm"
            @click="remove(r.id)"
            >Delete it</UiButton
          >
        </div>
      </li>
    </ol>
    <p v-else class="text-[12px] text-carbon-3 mb-4" data-testid="classification-rules-empty">
      No rules of your own yet. The built-in rules decide.
    </p>

    <form
      class="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 items-end"
      data-testid="classification-rule-form"
      @submit.prevent="save"
    >
      <div>
        <label for="rule-field" class="text-[12px] font-semibold text-carbon block mb-1"
          >When the</label
        >
        <select
          id="rule-field"
          v-model="draft.field"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
        >
          <option v-for="f in CLASSIFICATION_FIELDS" :key="f" :value="f">
            {{ CLASSIFICATION_FIELD_LABEL[f] }}
          </option>
        </select>
      </div>
      <div>
        <label for="rule-match" class="text-[12px] font-semibold text-carbon block mb-1"
          >Match</label
        >
        <select
          id="rule-match"
          v-model="draft.match_type"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
        >
          <option v-for="m in CLASSIFICATION_MATCH_TYPES" :key="m" :value="m">
            {{ CLASSIFICATION_MATCH_LABEL[m] }}
          </option>
        </select>
      </div>
      <div>
        <label for="rule-pattern" class="text-[12px] font-semibold text-carbon block mb-1"
          >Pattern</label
        >
        <input
          id="rule-pattern"
          v-model="draft.pattern"
          type="text"
          maxlength="200"
          autocomplete="off"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white font-mono"
          placeholder="migrations/**"
          :aria-invalid="problem !== null"
          aria-describedby="rule-pattern-problem"
        >
      </div>
      <div>
        <label for="rule-activity" class="text-[12px] font-semibold text-carbon block mb-1"
          >Activity</label
        >
        <select
          id="rule-activity"
          v-model="draft.activity"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          @change="pickActivity"
        >
          <option value="" disabled>Choose one</option>
          <option v-for="v in vocabulary" :key="v.label" :value="v.label">{{ v.label }}</option>
        </select>
      </div>
      <div>
        <label for="rule-use-case" class="text-[12px] font-semibold text-carbon block mb-1"
          >Use case (optional)</label
        >
        <select
          id="rule-use-case"
          v-model="draft.use_case"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          :disabled="useCases.length === 0"
        >
          <option value="">None</option>
          <option v-for="u in useCases" :key="u" :value="u">{{ u }}</option>
        </select>
      </div>
      <p
        id="rule-pattern-problem"
        class="text-xs text-rag-red sm:col-span-2 lg:col-span-5 min-h-[1rem]"
        role="alert"
        data-testid="classification-rule-problem"
      >
        {{ problem }}
      </p>
      <div class="flex gap-2 sm:col-span-2 lg:col-span-5">
        <UiButton
          type="submit"
          kind="primary"
          size="sm"
          :disabled="busy || !complete || full"
          data-testid="classification-rule-save"
        >
          {{ editingId ? 'Save rule' : 'Add rule' }}
        </UiButton>
        <UiButton v-if="editingId" kind="ghost" size="sm" :disabled="busy" @click="cancel"
          >Cancel</UiButton
        >
        <span v-if="full" class="text-xs text-carbon-3 self-center"
          >You have {{ limit }} rules. Remove one to add another.</span
        >
      </div>
    </form>
    <p
      v-if="error"
      class="text-xs text-rag-red mt-2"
      role="alert"
      data-testid="classification-rule-error"
    >
      {{ error }}
    </p>
  </UiCard>
</template>
