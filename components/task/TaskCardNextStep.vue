<!--
@component TaskCardNextStep
@kind component
@category action
@description The next open sub task on a board card (#940): its title, a round button that ticks it off right there, and the count of done sub tasks.
@usage <TaskCardNextStep :title="next.title" :done="2" :total="5" @tick="…" /> in TaskCard, under the title, for a card outside Erledigt whose task has an open sub task
@avoid Not the checklist (SubtaskChecklist in the task sheet) and not a card of its own: a sub task is never a card. Not a progress display (TaskProgressChip is the timebox).
@responsibility
- One line: round tick button, the sub task's title (one line, cut with an ellipsis), the count "2/5" in muted numerals at the end
- The tick button is the round 28 px button with a 44 px hit area (`data-round="sm"`, the card menu button's look and target); it is named "„{title}“ abhaken"
- A press on the button is never a drag, never opens the sheet and never reaches the card's keys: pointer, click and key events stop at it (as the card's menu button and the plan arrows do)
- `static` (the drag preview, a trash entry, a draft): the same line with a plain ring instead of the button, nothing to press
- The count is read as "2 von 5 Teilaufgaben erledigt"; the numerals themselves are hidden from assistive tech
-->
<template>
  <div class="task-next-step mt-0.5 -ms-1 flex items-center gap-1.5 text-sm text-toned" data-testid="task-next-step">
    <span v-if="static" class="flex size-7 shrink-0 items-center justify-center text-muted" aria-hidden="true">
      <UIcon name="i-ph-circle" class="size-5" />
    </span>
    <UButton
      v-else
      class="shrink-0"
      data-round="sm"
      color="neutral"
      variant="ghost"
      square
      icon="i-ph-circle"
      :aria-label="t('task.subtasks.tick', { title })"
      data-testid="task-next-step-tick"
      @pointerdown.stop
      @click.stop.prevent="emit('tick')"
      @keydown.stop
    />
    <span class="min-w-0 flex-1 truncate" data-private data-testid="task-next-step-title">{{ title }}</span>
    <span class="shrink-0 text-muted tabular-nums" data-testid="task-next-step-count">
      <span aria-hidden="true">{{ t('task.subtasks.count', { done, total }) }}</span>
      <span class="sr-only">{{ t('task.subtasks.countAria', { done, total }) }}</span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

defineOptions({ name: 'TaskCardNextStep' })

defineProps<{
  /** Title of the first open sub task */
  title: string
  /** How many sub tasks are ticked */
  done: number
  /** How many sub tasks the task has */
  total: number
  /** Nothing to press: the drag preview, a trash entry, a draft */
  static?: boolean
}>()

const emit = defineEmits<{
  /** The user ticked the sub task off */
  tick: []
}>()

const { t } = useI18n()
</script>
