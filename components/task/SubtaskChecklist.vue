<!--
@component SubtaskChecklist
@kind compound
@category input
@description The checklist of a task's sub tasks (#940), the body of the task sheet's tab "Teilaufgaben": tick, rename, delete, reorder and add steps of one task.
@usage <SubtaskChecklist :task-id="task.id" :can-complete="task.status !== TaskStatus.Done" @complete="changeStatus(TaskStatus.Done)" /> in TaskDetailContent's tab, only for a task whose source has sub tasks
@avoid Not a list of tasks (the board) and not the note (TaskDetailNotes). The next step on a board card is TaskCardNextStep. A sub task is never a card.
@responsibility
- Reads and writes through `useSubtasks` (every change goes through `useTaskSync.editSubtasks`); holds no list of its own
- Empty: one sentence (EmptyNote) and the add row, nothing else
- Rows (SubtaskRow) in a list named "Teilaufgaben"; a ticked row stays in place
- Add row: the last row, a plus where a row's checkbox sits. Enter adds the typed title at the end and keeps the focus in the field; a pasted text of several lines becomes one row per line (list marks cut off, `parseSubtaskLines`), a one-line paste is ordinary text
- Delete: at once, with a toast "Teilaufgabe gelöscht" that offers "Rückgängig" (the row comes back where it stood)
- Reorder: drag a row by its handle (own `DragDropProvider`, pointer and touch, `useSubtaskSortable`); Arrow up and Arrow down on the handle move it one place, the focus stays on the handle and the new position is announced in a polite live region
- All ticked and the task not done (`canComplete`): asks in place whether the task is done too (the question is scrolled into view when it opens), with one button "Als erledigt markieren" that emits `complete` (aligned with TaskCarryOverTriage: the same quiet block, one answer, no delete). Nothing completes by itself; unticking a row takes the question away
- Loading and failure have no state here: the task's own sync state (the card's cloud, the sync button) covers its sub tasks
-->
<template>
  <section class="subtask-list" data-testid="subtask-checklist">
    <EmptyNote v-if="rows.length === 0" class="mb-2" data-testid="subtask-empty">
      {{ t('task.subtasks.empty') }}
    </EmptyNote>

    <DragDropProvider v-else :sensors="subtaskSensors" :plugins="subtaskPlugins" @drag-end="onDragEnd">
      <ul class="subtask-list__rows" :aria-label="t('task.subtasks.listLabel')" data-testid="subtask-rows">
        <SubtaskRow
          v-for="(row, index) in rows"
          :key="row.id"
          :row="row"
          :index="index"
          @toggle="(done) => toggle(row.id, done)"
          @rename="(title) => rename(row.id, title)"
          @remove="onRemove(row.id)"
          @step="(delta) => onStep(row.id, index + delta)"
        />
      </ul>
    </DragDropProvider>

    <!-- The add row: the last row of the list, the plus sits where the checkbox of a row is -->
    <div class="subtask-row subtask-row--add">
      <span class="subtask-row__plus" aria-hidden="true"><UIcon name="i-ph-plus" class="size-4 text-muted" /></span>
      <UInput
        v-model="draft"
        variant="none"
        class="min-w-0 flex-1"
        :placeholder="t('task.subtasks.add')"
        :aria-label="t('task.subtasks.add')"
        enterkeyhint="done"
        data-private
        data-testid="subtask-add"
        @keydown.enter.prevent="commit"
        @paste="onPaste"
      />
    </div>

    <!-- Ask in place: every sub task is ticked, the task itself is not done. Nothing completes by itself -->
    <UCollapsible :open="asks" @animationend="showQuestion">
      <template #content>
        <div
          ref="question"
          class="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg bg-muted/50 py-1.5 ps-4 pe-1.5"
          role="group"
          :aria-labelledby="questionId"
          data-testid="subtask-all-done"
        >
          <p :id="questionId" class="text-body text-highlighted">{{ t('task.subtasks.allDone') }}</p>
          <UButton color="neutral" variant="soft" icon="i-ph-check" data-testid="subtask-complete" @click="emit('complete')">
            {{ t('task.contextMenu.markDone') }}
          </UButton>
        </div>
      </template>
    </UCollapsible>

    <p class="sr-only" aria-live="polite" data-testid="subtask-live">{{ announcement }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { DragDropProvider } from '@dnd-kit/vue'
import { isSortable } from '@dnd-kit/vue/sortable'
import { useToast } from '#imports'
import EmptyNote from '~/components/ui/EmptyNote.vue'
import SubtaskRow from '~/components/task/SubtaskRow.vue'
import { useSubtasks } from '~/composables/useSubtasks'
import { subtaskPlugins, subtaskSensors } from '~/composables/useSubtaskSortable'
import { isSubtaskList, parseSubtaskLines } from '~/lib/subtasks'

defineOptions({ name: 'SubtaskChecklist' })

const props = defineProps<{
  taskId: string
  /** The task is not done: the all-done question may show */
  canComplete?: boolean
}>()

const emit = defineEmits<{
  /** The user answered the all-done question: mark the task done */
  complete: []
}>()

const { t } = useI18n()
const toast = useToast()
const { rows, progress, add, toggle, rename, remove, move } = useSubtasks(() => props.taskId)

const questionId = `subtask-question-${useId()}`

/** The all-done question shows: every sub task is ticked and the task is not done */
const asks = computed(() => progress.value.allDone && props.canComplete === true)
const question = useTemplateRef<HTMLElement>('question')
/** The question opens under the add row, which may lie below the edge of the tab's scroll area: bring it into view */
function showQuestion() {
  if (asks.value) question.value?.scrollIntoView?.({ block: 'nearest' })
}
// Once when it opens (covers reduced motion, where no animation ends) and again when the block has its full height
watch(asks, async (open) => {
  if (!open) return
  await nextTick()
  showQuestion()
})

const draft = ref('')
function commit(event: KeyboardEvent) {
  // Enter that confirms an input method's composition is not the add
  if (event.isComposing) return
  add([draft.value])
  draft.value = ''
}
/** A pasted list becomes one row per line; a single line is pasted into the field as usual */
function onPaste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text') ?? ''
  if (!isSubtaskList(text)) return
  event.preventDefault()
  add(parseSubtaskLines(text))
}

/** Delete acts at once; the toast is the way back */
function onRemove(rowId: string) {
  const restore = remove(rowId)
  if (!restore) return
  const id = `subtask-deleted-${rowId}`
  toast.add({
    id,
    title: t('task.subtasks.deleted'),
    color: 'neutral',
    actions: [{
      label: t('common.undo'),
      color: 'neutral',
      variant: 'soft',
      onClick: () => {
        restore()
        toast.remove(id)
      },
    }],
  })
}

const announcement = ref('')
function announce(rowId: string, position: number) {
  const row = rows.value.find((entry) => entry.id === rowId)
  if (row) announcement.value = t('task.subtasks.moved', { title: row.title, position: position + 1, total: rows.value.length })
}

/** Keyboard move by the handle: the row moves one place and its handle keeps the focus (Vue may move the focused node) */
async function onStep(rowId: string, to: number) {
  const now = move(rowId, to)
  if (now < 0) return
  announce(rowId, now)
  await nextTick()
  document.querySelector<HTMLElement>(`[data-subtask-id="${CSS.escape(rowId)}"] [data-testid="subtask-handle"]`)?.focus()
}

/** A drop: dnd-kit has sorted the row to `index`; the list takes that order. A cancelled drag changes nothing */
function onDragEnd(event: { canceled: boolean; operation: { source: unknown } }) {
  const source = event.operation.source
  if (event.canceled || !source || !isSortable(source as never)) return
  const { id, initialIndex, index } = source as unknown as { id: string | number; initialIndex: number; index: number }
  if (initialIndex === index) return
  const now = move(String(id), index)
  if (now >= 0) announce(String(id), now)
}
</script>
