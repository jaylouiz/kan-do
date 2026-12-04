/**
 * @composable useNotionSubItems
 * @description Notion sub-items as sub tasks (#949): what the board's question and the settings field show, and what an
 * answer does. While the connection's choice is open, a fetch puts each parent's sub-items on it as a read-only
 * preview (`Task.sourceSubItems`); this composable tells for each preview row where its page stands today (a card in
 * a column, not planned, done), lists every sub-item card on today's board that a yes takes off (all parents of the
 * connection), and runs the answer:
 * - yes (the board's "Als Teilaufgaben zeigen", or the settings turning the field on): a running Jetzt timer of a
 *   leaving card stops and its time is pushed as on any stop; every preview becomes its parent's checklist and the
 *   sub-item tasks leave at once (D5: one whose push still waits leaves once it went through); a toast confirms. No
 *   other Notion write.
 * - no ("Als Karten lassen"): the choice is stored as `null`, a toast names the settings. The previews stay (the
 *   board shows them only while the choice is open; the settings field lists the cards a later yes takes off).
 * - off (the settings field back to "Kein Feld"): the open rows become tasks of their own again, not planned (a row
 *   whose create never went out is created as one); a ticked row comes back with the next fetch as Notion holds it.
 * The choice itself lives on the connection's mapping (`notionConfig.setSubItemsChoice`, D4).
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTasksStore } from '~/store/tasks'
import { useNotionConfigStore } from '~/store/notionConfig'
import { useTaskSync } from '~/composables/useTaskSync'
import { stopTaskTimer } from '~/composables/useTaskTimerDriver'
import { isNotPlanned } from '~/lib/taskPlanning'
import { TaskStatus } from '~/types/taskStatus'
import type { Task } from '~/types/task'

/** Where a sub-item's page stands today. */
export type SubItemPlace =
  | { kind: 'card'; status: TaskStatus }
  | { kind: 'notPlanned' }
  | { kind: 'done' }

export interface SubItemPreviewRow {
  id: string
  title: string
  place: SubItemPlace
}

export interface LeavingCard {
  taskId: string
  title: string
  status: TaskStatus
}

const SOURCE = 'notion' as const
/** The order the leaving cards are named in (the board's columns, Jetzt first). */
const COLUMN_ORDER = [TaskStatus.Progress, TaskStatus.Open, TaskStatus.Waiting, TaskStatus.Done]

export function useNotionSubItems() {
  const tasksStore = useTasksStore()
  const notionConfig = useNotionConfigStore()
  const { t } = useI18n()
  const toast = useToast()

  /** The board asks: the choice is open and the last fetch found the relation. */
  const asking = computed(() => notionConfig.subItems.kind === 'open' && notionConfig.foundSubItemRelation !== null)

  /** Whether `task`'s card and sheet show the sub-items and the question: the board asks and it has a preview. */
  function asksOn(task: Task | null | undefined): boolean {
    return asking.value && task?.source === SOURCE && (task.sourceSubItems?.length ?? 0) > 0
  }

  /** The tasks of the connection whose pages are sub-items in some parent's preview, by page id. */
  const subItemTasks = computed(() => {
    const pages = new Set<string>()
    for (const task of tasksStore.tasks) {
      if (task.source !== SOURCE || !task.sourceSubItems) continue
      for (const row of task.sourceSubItems) if (row.externalId) pages.add(row.externalId)
    }
    const byPage = new Map<string, Task>()
    for (const task of tasksStore.tasks) {
      if (task.source === SOURCE && task.externalId !== null && pages.has(task.externalId) && !task.sourceSubItems?.length) byPage.set(task.externalId, task)
    }
    return byPage
  })

  /** Every sub-item card on today's board (not "not planned") that a yes takes off, in board column order. */
  const leavingCards = computed<LeavingCard[]>(() => {
    return [...subItemTasks.value.values()]
      .filter((task) => !isNotPlanned(task))
      .map((task) => ({ taskId: task.id, title: task.title, status: task.status }))
      .sort((a, b) => COLUMN_ORDER.indexOf(a.status) - COLUMN_ORDER.indexOf(b.status))
  })

  /**
   * The cards a yes with `relation` takes off. The found relation's are `leavingCards` (its previews); another self
   * relation picked by hand in the settings (#1061) names the cards on today's board whose pages the last fetch would
   * have turned into rows under it (`notionConfig.subItemRowsOf`), in the same order.
   */
  function leavingCardsFor(relation: string | null | undefined): LeavingCard[] {
    if (!relation) return []
    if (relation === notionConfig.foundSubItemRelation) return leavingCards.value
    const pages = new Set(notionConfig.subItemRowsOf(relation))
    if (pages.size === 0) return []
    return tasksStore.tasks
      .filter((task) => task.source === SOURCE && task.externalId !== null && pages.has(task.externalId) && !isNotPlanned(task))
      .map((task) => ({ taskId: task.id, title: task.title, status: task.status }))
      .sort((a, b) => COLUMN_ORDER.indexOf(a.status) - COLUMN_ORDER.indexOf(b.status))
  }

  /** A card `leavingCardsFor(relation)` names is in Jetzt (the settings' consequence says its time is saved). */
  function leavesJetztFor(relation: string | null | undefined): boolean {
    return leavingCardsFor(relation).some((card) => card.status === TaskStatus.Progress)
  }

  /** A leaving card is in Jetzt: its time is saved (the question says so). */
  const leavesJetzt = computed(() => leavingCards.value.some((card) => card.status === TaskStatus.Progress))

  /** The preview of `task`'s sub-items with where each stands today. */
  function previewOf(task: Task | null | undefined): SubItemPreviewRow[] {
    return (task?.sourceSubItems ?? []).map((row) => {
      const held = row.externalId ? subItemTasks.value.get(row.externalId) : undefined
      let place: SubItemPlace
      if (held && held.status === TaskStatus.Done) place = { kind: 'done' }
      else if (held && !isNotPlanned(held)) place = { kind: 'card', status: held.status }
      else if (held) place = { kind: 'notPlanned' }
      else place = row.done ? { kind: 'done' } : { kind: 'notPlanned' }
      return { id: row.id, title: row.title, place }
    })
  }

  /** The column name of a status, as the board titles it. */
  function columnName(status: TaskStatus): string {
    switch (status) {
      case TaskStatus.Progress: return t('board.columns.progress')
      case TaskStatus.Waiting: return t('board.columns.waiting')
      case TaskStatus.Done: return t('board.columns.done')
      default: return t('board.columns.open')
    }
  }

  /**
   * Turns sub-items into sub tasks (`relation`: the sub-item relation to store). Stops a leaving Jetzt card's timer and
   * pushes its time (the push marks the task first, so it stays until the push went through, D5).
   */
  async function turnOn(relation: string): Promise<void> {
    const sync = useTaskSync()
    const pushes: Promise<unknown>[] = []
    for (const card of leavingCards.value) {
      if (card.status !== TaskStatus.Progress) continue
      stopTaskTimer(card.taskId)
      const task = tasksStore.task(card.taskId)
      if (task) pushes.push(sync.syncTaskToIntegration(task).catch(() => undefined))
    }
    notionConfig.setSubItemsChoice(relation)
    const waiting = tasksStore.adoptSubItems(SOURCE)
    if (waiting.length > 0) {
      await Promise.all(pushes)
      tasksStore.dropSubItemTasks(waiting)
    }
  }

  /** The board's answer. `yes`: sub-items become sub tasks across the connection; `no`: they stay cards. */
  async function answer(yes: boolean): Promise<void> {
    const relation = notionConfig.foundSubItemRelation
    if (yes) {
      if (relation === null) return
      const done = turnOn(relation)
      toast.add({ title: t('notionSubItems.toast.yesTitle'), description: t('notionSubItems.toast.description'), color: 'neutral' })
      await done
      return
    }
    notionConfig.setSubItemsChoice(null)
    toast.add({ title: t('notionSubItems.toast.noTitle'), description: t('notionSubItems.toast.description'), color: 'neutral' })
  }

  /**
   * The settings' "Speichern" with a changed "Teilaufgaben" field (#949): `next` is the relation or `null`. Turning on
   * converts as the board's yes (the cards leave), turning off releases the rows as tasks not planned, another relation
   * only changes the field (the next fetch reads it).
   */
  async function applySetting(next: string | null): Promise<void> {
    const before = notionConfig.subItems
    if (next === null) {
      const unsent = before.kind === 'yes' ? tasksStore.releaseSubtasks(SOURCE) : []
      notionConfig.setSubItemsChoice(null)
      // A row typed while its create waited (offline) never reached Notion: it becomes a task of its own, not planned,
      // as the released rows do (#990 review). A ticked one is done and needs no task.
      const { createTask } = useTaskSync()
      await Promise.all(unsent.filter((row) => !row.done).map((row) =>
        createTask({ title: row.title, status: TaskStatus.Open, notPlanned: true }, SOURCE).catch(() => undefined)))
      return
    }
    // Another relation than the one the previews were read with: they are not its sub-items, so only the choice is
    // stored and the next fetch brings that relation's rows (#990 review)
    if (before.kind === 'yes' || next !== notionConfig.foundSubItemRelation) {
      notionConfig.setSubItemsChoice(next)
      return
    }
    await turnOn(next)
  }

  return { asking, asksOn, leavingCards, leavingCardsFor, leavesJetzt, leavesJetztFor, previewOf, columnName, answer, applySetting }
}
