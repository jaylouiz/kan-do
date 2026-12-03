/**
 * @module e2e-seed
 * @description Dev-only plugin that seeds localStorage with test data via a URL query parameter.
 * Activated by appending `?seed=<mode>` to any URL when running the dev server.
 *
 * Supported modes:
 *   ?seed=local[&subtasks=1] — Local source, pre-populated tasks across all 4 columns; `&subtasks=1` (#940) gives three
 *                   of them a checklist of sub tasks (Offen 2/5, Jetzt 1/3, Wartet 4/12)
 *   ?seed=dayclose[&alldone=1] — Local source, board tailored to review the end-of-day closing sheet (#98, #237):
 *                   several tasks done today (three with a timebox: over, under, within; one without time, one with a long
 *                   title; two topics, one task without), one done yesterday, stale Offen/Jetzt/Wartet cards, a fresh card
 *                   without carry-over; `&alldone=1` leaves nothing open (the trophy headline). The day-close stage (#480)
 *                   opens from "Tag abschließen" (app bar, Erledigt CTA)
 *   ?seed=newday[-all][&daysago=n] — Local source, first start on a new day (#385): four tasks done n days ago (default 1),
 *                   not archived, plus an open and a waiting card; `newday-all` has nothing open. Writes `day-recap-store`
 *                   with `lastShownDay` n+1 days back, so the recap opens (`&daysago=3` reads "am Montag"-style copy).
 *                   Nothing moves by itself (#387): "Neuen Tag planen" in the recap is the fresh start, "Direkt zum Board"
 *                   keeps the board and shows the notice that offers it. `&nomarker=1` (every new-day seed) stores
 *                   no `lastNewDay`: the data of a version before the fresh start (the update from v0.16.0)
 *   ?seed=newday-back — the new day in full (#356, #387): like `newday`, plus a card in Jetzt (with time spent), a
 *                   second Offen card and a task that was not planned before. After "Neuen Tag planen" "Alle" shows the
 *                   group "Zuletzt geplant und nicht erledigt", the Wartet task in the same panel and "Weitere Aufgaben", and
 *                   Heute an empty Offen with its sentence
 *   ?seed=newday-notice — `newday-back` without the done tasks: no recap is due, so the board shows as it was left
 *                   and the notice that offers the fresh start is on it
 *   ?seed=demo    — Local source, the realistic demo board (#527, lib/demo-board.ts): a landscaping business owner's
 *                   offers, building sites, staff and bookkeeping. Offen has topics, activities and priorities that form
 *                   stacks under every grouping option, Jetzt a timebox with time spent, Wartet notes and carry-over,
 *                   Erledigt tasks done today and yesterday; topics come with colours and symbols. Writes the statistics
 *                   records of the done tasks too (the onboarding button does not: the backfill skips demo ids). Not an
 *                   E2E fixture: use `?seed=local` for specs. `&backlog=1` adds ten not-planned tasks under "Alle Aufgaben" ("Alle")
 *   ?seed=notion  — Notion stub mode (token = 'notion_test_stub'), pre-populated tasks; `&subitems=1` adds Notion's
 *                   sub-item relation and a parent with sub-items (#949)
 *   ?seed=mixed   — Local and Notion tasks side by side (Notion stub, default source Notion; `&default=local`
 *                   makes Local the default source); the Notion tasks are the stub's own pages
 *   ?seed=notion-sandbox[&label=<label>] — real Notion sandbox database (dev server only,
 *                   docs/testing/notion-sandbox.md); empty local cache, tasks load from Notion
 *   ?seed=clear   — clears all integration state (board-store, tasks-store, notionConfig, legacy linearConfig, settings-store)
 *                   , the trash (trash-store), the topic colours and symbols (topic-styles) and the persisted UI locale (kando-locale)
 *
 * Every mode but `clear` also writes settings-store with the Fokus overlay (#394) OFF, so touch taps and screenshots
 * are not affected; add `&focus=1` to see the overlay (the app default) on a seeded board. `&hints=1` (#800) starts the
 * intro hints as the welcome setup does, the welcome note or tour first (#853), `&hints=steps` the step hints of a user past
 * the welcome; without it a seeded board shows none.
 *
 * On desktop (dev), the seeded stores also go into the data file while it is still empty (the first `npm run tauri:dev`
 * launch, #413); a file with data is never touched.
 *
 * After seeding, the plugin removes the query param and reloads so the app starts cleanly.
 *
 * Usage:
 *   npm run dev
 *   open http://localhost:3000/tasks?seed=local
 *   open http://localhost:3000/tasks?seed=notion
 *
 * Also hands the specs `window.__kandoE2E.connectSource(id)`, the composable the Speicherorte page calls (#540): a
 * spec cannot import it by its `/_nuxt/` source path, which only exists under Vite dev. It runs inside the Nuxt app
 * context, like the page's own call, and resolves to its `ConnectResult`.
 *
 * Active when __NOTION_STUB_ALLOWED__ is true (dev + E2E production builds with
 * NOTION_STUB_ENABLED=true). Tree-shaken out of fully deployed production builds, hook included.
 */

import { seedDesktopStores } from '~/lib/dataStorage'
import { useSourceConnections } from '~/composables/useSourceConnections'
import type { IntegrationSourceId } from '~/types/taskSource'
import { isOverlayWindow } from '~/lib/overlayWindow'
import { seedBoardStore, seedTasksStore } from '~/lib/seedBoard'
import { buildSeedPlan, isSeedMode, type SeedOptions } from '~/lib/seedScenarios'

/** The query options of every mode, removed from the URL before the reload. */
const OPTION_PARAMS = ['focus', 'hints', 'subtasks', 'alldone', 'daysago', 'nomarker', 'backlog', 'default', 'subitems']

export default defineNuxtPlugin(async (nuxtApp) => {
  if (!__NOTION_STUB_ALLOWED__) return
  if (!import.meta.client) return
  if (isOverlayWindow()) return // the floating Now window seeds nothing (#383)

  ;(window as unknown as { __kandoE2E?: unknown }).__kandoE2E = {
    connectSource: (source: IntegrationSourceId) => nuxtApp.runWithContext(() => useSourceConnections().connectSource(source)),
  }

  const url = new URL(window.location.href)
  const seed = url.searchParams.get('seed')

  if (!seed) return

  // Every mode but the sandbox comes from the shared builder (lib/seedScenarios.ts, also Kan-do Next's scenarios, #1036)
  const param = (name: string) => url.searchParams.get(name)
  const hints = param('hints')
  const options: SeedOptions = {
    focus: param('focus') === '1',
    hints: hints === '1' ? 'welcome' : hints === 'steps' ? 'steps' : null,
    subtasks: param('subtasks') === '1',
    allDone: param('alldone') === '1',
    daysAgo: Number(param('daysago')) || undefined,
    noMarker: param('nomarker') === '1',
    backlog: param('backlog') === '1',
    defaultLocal: param('default') === 'local',
    subItems: param('subitems') === '1',
  }

  if (isSeedMode(seed)) {
    for (const name of OPTION_PARAMS) url.searchParams.delete(name)
    const plan = buildSeedPlan(seed, options)
    for (const key of plan.remove) localStorage.removeItem(key)
    for (const [key, value] of Object.entries(plan.set)) localStorage.setItem(key, JSON.stringify(value))
  } else if (seed === 'notion-sandbox') {
    // The sandbox seed keeps the seeds' settings (Fokus overlay off unless `&focus=1`, hints on request) and clean trash
    const sandboxPlan = buildSeedPlan('local', options)
    for (const key of sandboxPlan.remove) localStorage.removeItem(key)
    localStorage.setItem('settings-store', JSON.stringify(sandboxPlan.set['settings-store']))
    url.searchParams.delete('focus')
    url.searchParams.delete('hints')
    // The config (with the sandbox token) comes from the dev server, so it never appears in a URL or command
    const label = url.searchParams.get('label') ?? 'default'
    void fetch(`/api/dev/notion-sandbox-config?label=${encodeURIComponent(label)}`)
      .then(async (response) => {
        const body = await response.json()
        if (!response.ok) throw new Error(body?.data?.message ?? `HTTP ${response.status}`)
        localStorage.setItem('board-store', JSON.stringify(seedBoardStore('notion', [])))
        localStorage.setItem('tasks-store', JSON.stringify(seedTasksStore('notion', [], { carryOverByTaskId: {} })))
        localStorage.setItem('notionConfig', JSON.stringify({ config: body }))
        url.searchParams.delete('seed')
        url.searchParams.delete('label')
        window.location.replace(url.toString())
      })
      .catch((error: unknown) => {
        window.alert(`Notion sandbox seed failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    return
  } else {
    // Unknown seed mode — skip reload to avoid infinite loop
    return
  }

  // Desktop reads its data file, not localStorage: the first launch has created that file empty already, so hand the
  // seeded stores to Rust too (only into an empty file, #413). Awaited: the reload must find them.
  await seedDesktopStores(localStorage).catch(() => false)

  // Remove ?seed= param and reload so the app hydrates from the freshly seeded store
  url.searchParams.delete('seed')
  window.location.replace(url.toString())
})
