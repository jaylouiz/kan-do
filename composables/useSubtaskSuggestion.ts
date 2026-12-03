/**
 * @composable useSubtaskSuggestion
 * @description "Unterteilen" (#948): the on-device model (Apple Intelligence) suggests a few small steps for a task,
 * which become its sub tasks. Offered (`canSplit`) only in the Mac app with the model available, for a task whose source
 * has sub tasks and which has none yet (issue #948, D2). `split()` sends one request at a time (`pending`), adds the
 * steps at the end of the list through `useSubtasks.add` (the one sub task writer), also when the host closed
 * meanwhile, as long as the task still exists, and answers whether rows were added. A failure shows one toast
 * (`subtask_suggest`) and changes nothing (D3).
 */
import { computed, onMounted, ref, toValue, type MaybeRefOrGetter } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSubtasks } from '~/composables/useSubtasks'
import { useErrorHandler } from '~/composables/useErrorHandler'
import { useTasksStore } from '~/store/tasks'
import { appleIntelligenceAvailability, suggestSubtasks } from '~/lib/appleIntelligence'

/** What `handleError` logs for a failed suggestion; the toast is the context's text (`errors.subtaskSuggestFailed`) */
const SUGGEST_FAILED = 'Apple Intelligence suggested no sub tasks'

export function useSubtaskSuggestion(taskId: MaybeRefOrGetter<string | null | undefined>) {
  const tasksStore = useTasksStore()
  const { locale } = useI18n()
  const { handleError } = useErrorHandler()
  const subtasks = useSubtasks(taskId)

  /** The model answered `available` when the host mounted (read once per mount: it never prompts) */
  const available = ref(false)
  const pending = ref(false)

  onMounted(async () => {
    available.value = (await appleIntelligenceAvailability()) === 'available'
  })

  const canSplit = computed(() => available.value && subtasks.enabled.value && subtasks.rows.value.length === 0)

  /** Asks for steps and adds them; `true` when rows were added. A second call while one runs does nothing. */
  async function split(): Promise<boolean> {
    const id = toValue(taskId)
    const task = id ? tasksStore.task(id) : null
    if (pending.value || !task || !canSplit.value) return false
    pending.value = true
    try {
      const titles = await suggestSubtasks({ title: task.title, note: task.notes ?? undefined, locale: locale.value })
      // The task may be gone by now (deleted while the model thought): nothing to add to
      if (!tasksStore.task(task.id)) return false
      subtasks.add(titles)
      return true
    } catch (error) {
      // A fixed text: the kind ("timeout") must not read as a network failure, which would show the offline toast
      if (import.meta.dev) console.error('[subtask_suggest]', error)
      handleError(SUGGEST_FAILED, 'subtask_suggest')
      return false
    } finally {
      pending.value = false
    }
  }

  return { canSplit, pending, split } as const
}
