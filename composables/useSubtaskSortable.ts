/**
 * @composable useSubtaskSortable
 * @description Drag reorder of the task sheet's checklist of sub tasks (#940): one dnd-kit sortable per row, dragged by
 * its handle, inside the checklist's own `DragDropProvider` (the board's provider does not contain the sheet, so the
 * two never meet). It is the second place that registers a sortable, beside `useColumnSortable` for board cards and
 * stacks (`tests/config/rule-contracts.test.ts` names both). Pointer and touch only: the keyboard moves a row with the
 * arrow keys on its handle (SubtaskRow), without a lift and drop mode.
 */
import type { Ref } from 'vue'
import { Accessibility, Cursor, KeyboardSensor, PreventSelection, type DragDropManagerInput } from '@dnd-kit/dom'
import { useSortable } from '@dnd-kit/vue/sortable'

/** The one group of a checklist: its rows sort among themselves only. */
export const SUBTASK_GROUP = 'subtasks'

type Sensors = Extract<NonNullable<DragDropManagerInput['sensors']>, (...args: never[]) => unknown>
type Plugins = Extract<NonNullable<DragDropManagerInput['plugins']>, (...args: never[]) => unknown>

/**
 * The provider's sensors and plugins: no keyboard sensor and no dnd-kit announcements (the handle moves the row with
 * the arrow keys itself and the checklist announces the new position in its own live region).
 */
export const subtaskSensors: Sensors = (defaults) => defaults.filter((sensor) => sensor !== KeyboardSensor)
// `Cursor` and `PreventSelection` are left out as on the board (#285: each restyles every element at drag start); the
// handle's own cursor and the list's `user-select` while a row is dragged do their jobs (task-detail.css)
export const subtaskPlugins: Plugins = (defaults) => defaults.filter((plugin) => plugin !== Accessibility && plugin !== Cursor && plugin !== PreventSelection)

/**
 * Registers a checklist row.
 * @param id      - the row's id
 * @param index   - its position in the list
 * @param element - the row element
 * @param handle  - the element that starts the drag
 */
export function useSubtaskSortable(id: Ref<string>, index: Ref<number>, element: Ref<HTMLElement | null>, handle: Ref<HTMLElement | null>) {
  const { isDragSource } = useSortable({ id, index, group: SUBTASK_GROUP, element, handle })
  return { isDragSource }
}
