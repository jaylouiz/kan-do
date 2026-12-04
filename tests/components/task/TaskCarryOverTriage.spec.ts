import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import TaskCarryOverTriage from '~/components/task/TaskCarryOverTriage.vue'
import { useTasksStore } from '~/store/tasks'
import { TaskStatus } from '~/types/taskStatus'
import type { Task } from '~/types/task'
import { mapHelpers } from '~/utils/mapHelpers'
import { useBoardStore } from '~/store/board'

// "Unterteilen" (#948): the model and the one sub task writer are faked; the model is unsupported unless a test says so
const ai = vi.hoisted(() => ({ availability: vi.fn(), suggest: vi.fn(), handleError: vi.fn() }))
vi.mock('~/lib/appleIntelligence', () => ({ appleIntelligenceAvailability: ai.availability, suggestSubtasks: ai.suggest }))
vi.mock('~/composables/useErrorHandler', () => ({ useErrorHandler: () => ({ handleError: ai.handleError }) }))
vi.mock('~/composables/useTaskSync', async () => {
  const { useTasksStore } = await import('~/store/tasks')
  return {
    useTaskSync: () => ({
      editSubtasks: (id: string, next: unknown[]) => {
        useTasksStore().updateTask(id, { subtasks: next.length > 0 ? next : undefined } as never)
        return Promise.resolve(true)
      },
    }),
  }
})

vi.mock('~/store/taskStatistics', () => ({
  useTaskStatisticsStore: () => ({ syncExistingDoneTasks: vi.fn(), updateTaskRecord: vi.fn() }),
}))

const UButton = { inheritAttrs: false, emits: ['click'], template: '<button v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' }

function makeTask(id: string, status: TaskStatus = TaskStatus.Open): Task {
  return {
    id, title: `Task ${id}`, status, activity: null, topic: null, topicColorCode: null,
    priority: 1, notes: null, timeBoxSeconds: null, timeSpentSeconds: 0, timerId: null,
  }
}

const render = (props: { taskId: string; compact?: boolean }) =>
  mount(TaskCarryOverTriage, { props, global: { stubs: { UButton, UTooltip: true } } })

describe('TaskCarryOverTriage (#99)', () => {
  let store: ReturnType<typeof useTasksStore>

  beforeEach(() => {
    ai.availability.mockReset().mockResolvedValue('unsupported')
    ai.suggest.mockReset()
    ai.handleError.mockReset()
    setActivePinia(createPinia())
    store = useTasksStore()
    store.setTasks([makeTask('a'), makeTask('w', TaskStatus.Waiting), makeTask('fresh')])
    for (let day = 1; day <= 6; day++) store.recordCarryOver(`2026-10-0${day}`)
    store.addTask(makeTask('new'))
  })

  it('sheet block: one sentence with the day count and exactly two buttons (#247)', () => {
    const block = render({ taskId: 'a' }).get('[data-testid="carry-over-triage"]')
    expect(block.classes()).toContain('bg-muted/50')
    expect(block.text()).toContain('Seit 6 Tagen eingeplant. Ist sie wirklich wichtig?')
    expect(block.findAll('button').map(b => b.text())).toEqual(['Ja, behalten', 'Nein, löschen'])
    expect(block.find('[data-testid="carry-over-smaller"]').exists()).toBe(false)
  })

  it('sheet block: Keep turns the box into a status confirmation with the tip and stays (#247)', async () => {
    const wrapper = render({ taskId: 'a' })
    await wrapper.get('[data-testid="carry-over-keep"]').trigger('click')
    expect(wrapper.emitted('kept')).toHaveLength(1)
    expect(mapHelpers.get(store.carryOverByTaskId, 'a')?.keptAtDays).toBe(5)
    const status = wrapper.get('[data-testid="carry-over-kept-status"]')
    expect(status.attributes('role')).toBe('status')
    expect(status.text()).toContain('Die Aufgabe bleibt auf deinem Board')
    expect(status.text()).toContain('Tipp: Plane zunächst den kleinstmöglichen, ersten Schritt.')
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('sheet block: "Nein, löschen" only emits delete (the host confirms)', async () => {
    const wrapper = render({ taskId: 'a' })
    await wrapper.get('[data-testid="carry-over-delete"]').trigger('click')
    expect(wrapper.emitted('delete')).toHaveLength(1)
    expect(mapHelpers.get(store.carryOverByTaskId, 'a')?.keptAtDays ?? null).toBeNull()
  })

  it('compact: no wash, no heading or dots, the group is named by the nudge sentence', () => {
    const block = render({ taskId: 'a', compact: true }).get('[data-testid="carry-over-triage"]')
    expect(block.classes()).not.toContain('bg-muted/50')
    expect(block.find('h3').exists()).toBe(false)
    expect(block.find('[data-testid="carry-over-dots"]').exists()).toBe(false)
    expect(block.attributes('aria-label')).toBe('Immer noch da: an 6 Tagen eingeplant.')
    expect(block.findAll('button')).toHaveLength(3)
  })

  it('compact: the two quiet actions are ghost, delete is soft red of the default size (#551)', () => {
    const buttons = render({ taskId: 'a', compact: true }).findAll('button')
    expect(buttons.map(b => b.attributes('variant'))).toEqual(['ghost', 'ghost', 'soft'])
    expect(buttons.map(b => b.attributes('size'))).toEqual([undefined, undefined, undefined])
  })

  it('emits the same actions in compact mode; Keep silences the nudge', async () => {
    const wrapper = render({ taskId: 'a', compact: true })
    await wrapper.get('[data-testid="carry-over-smaller"]').trigger('click')
    await wrapper.get('[data-testid="carry-over-delete"]').trigger('click')
    expect(wrapper.emitted('smaller')).toHaveLength(1)
    expect(wrapper.emitted('delete')).toHaveLength(1)

    await wrapper.get('[data-testid="carry-over-keep"]').trigger('click')
    expect(wrapper.emitted('kept')).toHaveLength(1)
    expect(mapHelpers.get(store.carryOverByTaskId, 'a')?.keptAtDays).toBe(5)
    expect(wrapper.find('[data-testid="carry-over-triage"]').exists()).toBe(false)
  })

  it('renders nothing for Wartet cards or below the threshold', () => {
    expect(render({ taskId: 'w' }).find('[data-testid="carry-over-triage"]').exists()).toBe(false)
    expect(render({ taskId: 'new' }).find('[data-testid="carry-over-triage"]').exists()).toBe(false)
  })

  it('names the upstream consequence by the task\'s own source on a mixed board whose default is Local (#325)', () => {
    useBoardStore().setSources({ connected: ['notion'], default: 'local' })
    store.updateTask('a', { source: 'notion', externalId: 'a' })
    store.updateTask('w', { source: 'local', externalId: null })
    store.updateTask('fresh', { source: 'local', externalId: null })
    // 'a' is the Notion task, the board default is Local: the label must follow the task
    expect(render({ taskId: 'a', compact: true }).get('[data-testid="carry-over-delete"]').text()).toBe('Löschen, auch in Notion')

    store.updateTask('a', { source: 'local', externalId: null })
    expect(render({ taskId: 'a', compact: true }).get('[data-testid="carry-over-delete"]').text()).toBe('Löschen')

    // And the other way round: a Notion task on a board that defaults to Notion keeps its label, a Local one has none
    useBoardStore().setSources({ connected: ['notion'], default: 'notion' })
    expect(render({ taskId: 'a', compact: true }).get('[data-testid="carry-over-delete"]').text()).toBe('Löschen')
    store.updateTask('a', { source: 'notion', externalId: 'a' })
    expect(render({ taskId: 'a', compact: true }).get('[data-testid="carry-over-delete"]').text()).toBe('Löschen, auch in Notion')
  })

  describe('Unterteilen (#948)', () => {
    const renderReady = async (props: { taskId: string; compact?: boolean }, availability = 'available') => {
      ai.availability.mockResolvedValue(availability)
      store.updateTask(props.taskId, { source: 'local', externalId: null })
      const wrapper = render(props)
      await flushPromises()
      return wrapper
    }

    it('sits between Keep and Delete when the model is available for a Local task without sub tasks', async () => {
      const wrapper = await renderReady({ taskId: 'a' })
      expect(wrapper.findAll('button').map(b => b.text())).toEqual(['Ja, behalten', 'Unterteilen', 'Nein, löschen'])
    })

    it('is not offered when the model is not available, the task has sub tasks, the source has none, or compact', async () => {
      expect((await renderReady({ taskId: 'a' }, 'not-enabled')).find('[data-testid="carry-over-split"]').exists()).toBe(false)
      expect((await renderReady({ taskId: 'a', compact: true })).find('[data-testid="carry-over-split"]').exists()).toBe(false)
      store.updateTask('a', { subtasks: [{ id: 's1', title: 'Schon da', done: false }] })
      expect((await renderReady({ taskId: 'a' })).find('[data-testid="carry-over-split"]').exists()).toBe(false)
      store.updateTask('a', { subtasks: undefined })
      ai.availability.mockResolvedValue('available')
      store.updateTask('a', { source: 'notion', externalId: 'a' })
      const notion = render({ taskId: 'a' })
      await flushPromises()
      expect(notion.find('[data-testid="carry-over-split"]').exists()).toBe(false)
    })

    it('adds the steps as open sub tasks, counts as Keep without the confirmation and emits split', async () => {
      ai.suggest.mockResolvedValue(['Unterlagen sammeln', 'Formular öffnen'])
      const wrapper = await renderReady({ taskId: 'a' })
      await wrapper.get('[data-testid="carry-over-split"]').trigger('click')
      await flushPromises()
      expect(ai.suggest).toHaveBeenCalledWith({ title: 'Task a', note: undefined, locale: 'de' })
      expect(store.task('a')?.subtasks?.map(row => [row.title, row.done])).toEqual([['Unterlagen sammeln', false], ['Formular öffnen', false]])
      expect(wrapper.emitted('split')).toHaveLength(1)
      expect(wrapper.emitted('kept')).toBeUndefined()
      expect(mapHelpers.get(store.carryOverByTaskId, 'a')?.keptAtDays).toBe(5)
      expect(wrapper.find('[data-testid="carry-over-kept"]').exists()).toBe(false)
    })

    it('sends one request while one runs (a double press) and shows the loading state', async () => {
      let answer: (titles: string[]) => void = () => {}
      ai.suggest.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const wrapper = await renderReady({ taskId: 'a' })
      await wrapper.get('[data-testid="carry-over-split"]').trigger('click')
      await wrapper.get('[data-testid="carry-over-split"]').trigger('click')
      expect(wrapper.get('[data-testid="carry-over-split"]').attributes('loading')).toBe('true')
      answer(['Eins', 'Zwei', 'Drei'])
      await flushPromises()
      expect(ai.suggest).toHaveBeenCalledTimes(1)
      expect(store.task('a')?.subtasks).toHaveLength(3)
    })

    it('two hosts of the same task share the request: a press in the second while the first runs sends nothing (#948 iteration 2)', async () => {
      let answer: (titles: string[]) => void = () => {}
      ai.suggest.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const first = await renderReady({ taskId: 'a' })
      const second = render({ taskId: 'a' })
      await flushPromises()
      await first.get('[data-testid="carry-over-split"]').trigger('click')
      expect(second.get('[data-testid="carry-over-split"]').attributes('loading')).toBe('true')
      await second.get('[data-testid="carry-over-split"]').trigger('click')
      answer(['Eins', 'Zwei', 'Drei'])
      await flushPromises()
      expect(ai.suggest).toHaveBeenCalledTimes(1)
      expect(store.task('a')?.subtasks).toHaveLength(3)
    })

    it('a failure shows one error and changes nothing; the button can be pressed again', async () => {
      ai.suggest.mockRejectedValueOnce(Object.assign(new Error('apple-intelligence: guardrail'), { kind: 'guardrail' }))
      const wrapper = await renderReady({ taskId: 'a' })
      await wrapper.get('[data-testid="carry-over-split"]').trigger('click')
      await flushPromises()
      expect(ai.handleError).toHaveBeenCalledTimes(1)
      expect(ai.handleError.mock.calls[0]?.[1]).toBe('subtask_suggest')
      // The kind never reaches the text: "timeout" would read as a network failure (offline toast)
      expect(String(ai.handleError.mock.calls[0]?.[0])).not.toMatch(/timeout|guardrail/)
      expect(store.task('a')?.subtasks).toBeUndefined()
      expect(wrapper.emitted('split')).toBeUndefined()
      expect(mapHelpers.get(store.carryOverByTaskId, 'a')?.keptAtDays ?? null).toBeNull()
      expect(wrapper.find('[data-testid="carry-over-split"]').attributes('loading')).toBe('false')
    })

    it('adds nothing when the task was deleted while the model worked', async () => {
      let answer: (titles: string[]) => void = () => {}
      ai.suggest.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const wrapper = await renderReady({ taskId: 'a' })
      await wrapper.get('[data-testid="carry-over-split"]').trigger('click')
      store.removeTask('a')
      answer(['Eins'])
      await flushPromises()
      expect(store.task('a')).toBeFalsy()
      expect(wrapper.emitted('split')).toBeUndefined()
    })
  })
})
