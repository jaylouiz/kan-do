/**
 * @composable useSubtasks
 * @description A task's checklist of sub tasks for the UI (#940): the rows, their progress, and the user's actions
 * (add, tick, rename, delete with its way back, move). Whether the task has a checklist at all is the capability of its
 * source (`sourceCan(source, 'subtasks')`: Local and Todoist), never the source's name; without it `enabled` is false
 * and nothing is shown. Every action writes the whole list through `useTaskSync.editSubtasks`, the one writer, so a
 * synced source gets the change at once (or when it is reachable again).
 */
import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useTasksStore } from '~/store/tasks'
import { useTaskSync } from '~/composables/useTaskSync'
import { sourceCan } from '~/lib/taskSources'
import { generateSubtaskId, subtaskProgress } from '~/lib/subtasks'
import type { Subtask } from '~/types/task'

export function useSubtasks(taskId: MaybeRefOrGetter<string | null | undefined>) {
  const tasksStore = useTasksStore()
  const task = computed(() => {
    const id = toValue(taskId)
    return id ? tasksStore.task(id) : null
  })

  /** The task's source has sub tasks: the tab and the card line exist */
  const enabled = computed(() => task.value !== null && sourceCan(task.value.source, 'subtasks'))
  const rows = computed<Subtask[]>(() => (enabled.value ? task.value?.subtasks ?? [] : []))
  const progress = computed(() => subtaskProgress(rows.value))

  const write = (next: Subtask[]): void => {
    const id = task.value?.id
    if (id && enabled.value) void useTaskSync().editSubtasks(id, next)
  }

  /** Adds one open row per title at the end; blank titles are left out */
  function add(titles: readonly string[]): void {
    const fresh = titles.map((title) => title.trim()).filter((title) => title !== '')
      .map((title): Subtask => ({ id: generateSubtaskId(), title, done: false }))
    if (fresh.length > 0) write([...rows.value, ...fresh])
  }

  /** Ticks or unticks a row; it stays where it is */
  function toggle(rowId: string, done: boolean): void {
    write(rows.value.map((row) => (row.id === rowId ? { ...row, done } : row)))
  }

  /** Renames a row; an empty title is refused (the row keeps its title) */
  function rename(rowId: string, title: string): void {
    const clean = title.trim()
    if (clean === '') return
    write(rows.value.map((row) => (row.id === rowId ? { ...row, title: clean } : row)))
  }

  /**
   * Deletes a row at once. Returns the way back for the undo toast: it puts the row back where it stood (as it was,
   * with the id its source knew it by, so a delete that was not sent yet is simply not sent), or `null` for an
   * unknown row.
   */
  function remove(rowId: string): (() => void) | null {
    const index = rows.value.findIndex((row) => row.id === rowId)
    if (index < 0) return null
    const row = { ...rows.value[index]! }
    write(rows.value.filter((entry) => entry.id !== rowId))
    return () => {
      if (rows.value.some((entry) => entry.id === row.id)) return
      const next = [...rows.value]
      next.splice(Math.min(index, next.length), 0, row)
      write(next)
    }
  }

  /** Moves a row to the 0-based position `to` (clamped); returns the position it has now, -1 for an unknown row */
  function move(rowId: string, to: number): number {
    const from = rows.value.findIndex((row) => row.id === rowId)
    if (from < 0) return -1
    const target = Math.min(Math.max(to, 0), rows.value.length - 1)
    if (target === from) return from
    const next = [...rows.value]
    const [row] = next.splice(from, 1)
    next.splice(target, 0, row!)
    write(next)
    return target
  }

  return { task, enabled, rows, progress, add, toggle, rename, remove, move } as const
}
