#!/usr/bin/env node
/**
 * Todoist dev sandbox (#1018): seeds, inspects, probes and tears down projects in a separate Todoist test account,
 * so Todoist work needs no manual clicks and never touches real data. Setup and usage: docs/testing/todoist-sandbox.md.
 * Runs under plain Node 24 (type stripping).
 *
 *   node scripts/todoist-sandbox.mts reset [--scenario board] [--label default]
 *   node scripts/todoist-sandbox.mts seed <scenario> [--label default]
 *   node scripts/todoist-sandbox.mts inspect [--label default]
 *   node scripts/todoist-sandbox.mts probe          # the live checks of #991, #1028 and #1029, request shapes and answers
 *   node scripts/todoist-sandbox.mts teardown [--label default | --all]
 *
 * The token lives only in the macOS Keychain (item `kan-do-todoist-sandbox`, account = the test account's email) and is
 * read in memory; it is never in an argument, URL, file or output. Before every command the guard checks that the token
 * belongs to that account and that the account holds no project other than the Inbox and `kan-do sandbox · <label>`.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const KEYCHAIN_SERVICE = 'kan-do-todoist-sandbox'
export const PROJECT_PREFIX = 'kan-do sandbox'
export const API_BASE = 'https://api.todoist.com/api/v1'
const KEYCHAIN_NOT_FOUND = 44

export const SETUP_STEPS = [
  `The Todoist sandbox has no credentials yet (Keychain item "${KEYCHAIN_SERVICE}" is missing). One-time setup, by the user:`,
  '1. Create a SEPARATE free Todoist account (not your own), e.g. with a +alias mail address.',
  '2. Todoist → Settings → Integrations → Developer → copy the API token.',
  `3. Store it, prompted (the secret never goes on the command line): security add-generic-password -s ${KEYCHAIN_SERVICE} -a <test account email> -w`,
  '   (`-w` as the last option makes `security` ask for the password; `-U` updates an existing item.)',
  '4. Optional: add "Bash(npm run todoist:sandbox *)" to permissions.allow in .claude/settings.json.',
].join('\n')

/** An expected failure: the message is printed, the process exits with `exitCode` (1 refused, 2 setup missing). */
export class SandboxError extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 1) {
    super(message)
    this.exitCode = exitCode
  }
}

export type Security = (args: string[]) => string
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text: () => Promise<string> }>

const realSecurity: Security = args => execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

/** The token and the account email of the Keychain item. Throws a `SandboxError(…, 2)` with the setup steps when the item is missing. */
export function readCredentials(security: Security = realSecurity): { token: string; account: string } {
  let attributes: string
  let token: string
  try {
    // Two calls: the attribute listing never contains the secret; `-w` prints only the secret.
    attributes = security(['find-generic-password', '-s', KEYCHAIN_SERVICE])
    token = security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w']).trim()
  } catch (error) {
    const status = (error as { status?: number }).status
    if (status === KEYCHAIN_NOT_FOUND || status === undefined) throw new SandboxError(SETUP_STEPS, 2)
    throw new SandboxError(`The Keychain refused to read "${KEYCHAIN_SERVICE}" (exit ${status}). Unlock the login keychain and allow access.`, 2)
  }
  const account = /"acct"<blob>="([^"]*)"/.exec(attributes)?.[1]?.trim().toLowerCase()
  if (!token || !account || !account.includes('@')) {
    throw new SandboxError(`Keychain item "${KEYCHAIN_SERVICE}" needs the test account's email as its account (-a) and the API token as its password.\n${SETUP_STEPS}`, 2)
  }
  return { token, account }
}

/** Shape of a Todoist API token for a 401 hint (length and hex only, never the value): a mis-stored token is usually not 40 hex characters. */
export const tokenShape = (token: string) => `${token.length} characters, ${/^[0-9a-f]+$/i.test(token) ? 'hex' : 'not all hex'}; a Todoist API token is 40 hex characters`

/** Replaces every occurrence of the token, so no output or error can carry it. */
export function scrub(text: string, token: string): string {
  return token ? text.split(token).join('***') : text
}

/** The key shape of a JSON body, never its values: `{a,b}`, `array(n)`, or the type of a scalar. */
export function shapeOf(body: unknown): string {
  if (Array.isArray(body)) return `array(${body.length})`
  if (body && typeof body === 'object') return `{${Object.keys(body).sort().join(',')}}`
  return body === null ? 'null' : typeof body
}

export interface Answer { status: number; body: unknown }
export interface Client {
  request(method: string, path: string, body?: Record<string, unknown>, headers?: Record<string, string>): Promise<Answer>
}

export function createClient(token: string, fetchImpl: Fetch): Client {
  return {
    async request(method, path, body, headers = {}) {
      const response = await fetchImpl(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const text = await response.text()
      let parsed: unknown = text
      try { parsed = text ? JSON.parse(text) : null } catch { /* a non-JSON answer stays text */ }
      return { status: response.status, body: parsed }
    },
  }
}

interface Project { id: string; name: string; inbox_project?: boolean; is_inbox_project?: boolean }
interface Task { id: string; content: string; parent_id?: string | null; child_order?: number; checked?: boolean }

async function listAll<T>(client: Client, path: string): Promise<T[]> {
  const out: T[] = []
  let cursor: string | null = null
  do {
    const sep = path.includes('?') ? '&' : '?'
    const { status, body } = await client.request('GET', `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    if (status !== 200) throw new SandboxError(`GET ${path} answered ${status}`)
    const page = body as { results?: T[]; next_cursor?: string | null }
    out.push(...(page.results ?? []))
    cursor = page.next_cursor ?? null
  } while (cursor)
  return out
}

export const projectName = (label: string) => `${PROJECT_PREFIX} · ${label}`
const isSandboxProject = (p: Project) => p.name.startsWith(`${PROJECT_PREFIX} · `)
const isInbox = (p: Project) => p.inbox_project === true || p.is_inbox_project === true

/** Refuses (exit 1) unless the token is the test account's and the account holds nothing but the Inbox and sandbox projects. Returns the sandbox projects. */
export async function assertSandbox(client: Client, account: string, token: string): Promise<Project[]> {
  const me = await client.request('GET', '/user')
  if (me.status === 401 || me.status === 403) throw new SandboxError(`The stored token was refused by Todoist (${me.status}; stored token: ${tokenShape(token)}); create a new one and store it again (docs/testing/todoist-sandbox.md).`, 2)
  if (me.status !== 200) throw new SandboxError(`Todoist answered ${me.status} to GET /user (not a token problem, e.g. rate limit or outage); try again later. Nothing was changed.`)
  const email = String((me.body as { email?: string }).email ?? '').toLowerCase()
  if (email !== account) throw new SandboxError(`Refused: the token belongs to a different account than the Keychain item's account (${account}). Nothing was changed.`)
  const projects = await listAll<Project>(client, '/projects')
  const foreign = projects.filter(p => !isInbox(p) && !isSandboxProject(p))
  if (foreign.length) {
    throw new SandboxError(`Refused: this account has ${foreign.length} project(s) that are not sandbox projects, so it does not look like a test account. Nothing was changed.`)
  }
  return projects.filter(isSandboxProject)
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

export interface SeedTask { content: string; children?: string[]; done?: boolean; doneChildren?: string[] }

export const SCENARIOS: Record<string, SeedTask[]> = {
  board: [
    { content: 'Angebot für Kunde A schreiben', children: ['Gliederung', 'Preise prüfen', 'Text'] },
    { content: 'Pull Requests reviewen' },
    { content: 'Rechnung prüfen' },
    { content: 'Wochenplanung', children: ['Termine sichten'], doneChildren: ['Ziele festlegen'] },
  ],
  empty: [],
  edge: [
    { content: 'Umlaute äöü ß und Emoji 🚀' },
    { content: 'Ein sehr langer Titel, '.repeat(12).trim() },
    { content: 'Erledigte Aufgabe', done: true },
  ],
}

export function scenarioNames(): string[] { return Object.keys(SCENARIOS) }

async function must(client: Client, method: string, path: string, body?: Record<string, unknown>): Promise<unknown> {
  const { status, body: answer } = await client.request(method, path, body)
  if (status < 200 || status >= 300) throw new SandboxError(`${method} ${path} answered ${status}`)
  return answer
}

const createTask = async (client: Client, projectId: string, content: string, parentId?: string) =>
  (await must(client, 'POST', '/tasks', { content, project_id: projectId, ...(parentId ? { parent_id: parentId } : {}) }) as Task).id

export async function seedProject(client: Client, projectId: string, scenario: string): Promise<number> {
  const tasks = SCENARIOS[scenario]
  if (!tasks) throw new SandboxError(`Unknown scenario "${scenario}". Known: ${scenarioNames().join(', ')}.`)
  let count = 0
  for (const t of tasks) {
    const id = await createTask(client, projectId, t.content)
    count++
    for (const child of t.children ?? []) { await createTask(client, projectId, child, id); count++ }
    for (const child of t.doneChildren ?? []) {
      const childId = await createTask(client, projectId, child, id)
      await must(client, 'POST', `/tasks/${childId}/close`)
      count++
    }
    if (t.done) await must(client, 'POST', `/tasks/${id}/close`)
  }
  return count
}

async function createProject(client: Client, label: string): Promise<string> {
  return (await must(client, 'POST', '/projects', { name: projectName(label) }) as Project).id
}

async function deleteProjects(client: Client, projects: Project[]): Promise<void> {
  for (const p of projects) await must(client, 'DELETE', `/projects/${p.id}`)
}

// ---------------------------------------------------------------------------
// Probe: the live checks of #991 (1-3), #1028 (4), #1029 (5) and #1065 (6)
// ---------------------------------------------------------------------------

export interface ProbeStep { check: string; request: string; requestKeys: string; status: number; responseShape: string }

export async function probe(client: Client, projectId: string): Promise<{ steps: ProbeStep[]; notes: string[] }> {
  const steps: ProbeStep[] = []
  const notes: string[] = []
  const send = async (check: string, method: string, path: string, body?: Record<string, unknown>, headers?: Record<string, string>) => {
    const answer = await client.request(method, path, body, headers)
    steps.push({ check, request: `${method} ${path.replace(/[0-9a-zA-Z]{16,}/g, ':id')}`, requestKeys: body ? shapeOf(body) : '-', status: answer.status, responseShape: shapeOf(answer.body) })
    return answer
  }
  const idOf = (answer: Answer) => (answer.body as Task).id

  // 1. Tick a sub task while the parent is done: Todoist closed the child with the parent already.
  const parent = idOf(await send('1 tick while parent done', 'POST', '/tasks', { content: 'probe parent', project_id: projectId }))
  const child = idOf(await send('1 tick while parent done', 'POST', '/tasks', { content: 'probe child', project_id: projectId, parent_id: parent }))
  await send('1 tick while parent done', 'POST', `/tasks/${parent}/close`)
  const second = await send('1 tick while parent done', 'POST', `/tasks/${child}/close`)
  const after = await send('1 tick while parent done', 'GET', `/tasks/${child}`)
  notes.push(`check 1: the second close of the child answered ${second.status}; reading the child afterwards answered ${after.status}${after.status === 200 ? ` (checked: ${String((after.body as Task).checked)})` : ''}`)

  // 2. A repeated create with the same X-Request-Id.
  const requestId = randomUUID()
  const headers = { 'X-Request-Id': requestId }
  const first = await send('2 repeated create, same X-Request-Id', 'POST', '/tasks', { content: 'probe request id', project_id: projectId }, headers)
  const repeat = await send('2 repeated create, same X-Request-Id', 'POST', '/tasks', { content: 'probe request id', project_id: projectId }, headers)
  const copies = (await listAll<Task>(client, `/tasks?project_id=${projectId}`)).filter(t => t.content === 'probe request id').length
  notes.push(`check 2: answers ${first.status} and ${repeat.status}; same id returned: ${first.status === 200 && repeat.status === 200 && idOf(first) === idOf(repeat)}; tasks with that content in the project: ${copies} (1 = Todoist dropped the repeat)`)

  // 3. The sub task run-through: add, rename, reorder, tick, reopen, delete.
  const run = idOf(await send('3 sub task run-through', 'POST', '/tasks', { content: 'run parent', project_id: projectId }))
  const sub = idOf(await send('3 sub task run-through', 'POST', '/tasks', { content: 'run sub', project_id: projectId, parent_id: run, order: 1 }))
  await send('3 sub task run-through', 'POST', `/tasks/${sub}`, { content: 'run sub renamed' })
  await send('3 sub task run-through', 'POST', `/tasks/${sub}`, { child_order: 2 }) // the SDK's updateTask sends `child_order` for `order`
  await send('3 sub task run-through', 'POST', `/tasks/${sub}/close`)
  await send('3 sub task run-through', 'POST', `/tasks/${sub}/reopen`)
  await send('3 sub task run-through', 'DELETE', `/tasks/${sub}`)
  await send('3 sub task run-through', 'POST', `/tasks/${run}/close`)
  await send('3 sub task run-through', 'POST', `/tasks/${run}/reopen`)
  await send('3 sub task run-through', 'POST', `/tasks/${sub}/close`) // a close of the deleted child
  notes.push('check 3: see the status column; the last row is a close of the deleted sub task (what a push after a delete meets)')

  // 4. A repeated Sync API item_add with the same uuid and temp_id (#1028): how kan-do creates a sub task, so a retry after
  // a lost answer is the same command. Todoist runs a uuid once and answers the repeat with the first create's id
  const syncParent = idOf(await send('4 repeated item_add, same uuid', 'POST', '/tasks', { content: 'probe sync parent', project_id: projectId }))
  const uuid = randomUUID()
  const command = { commands: [{ type: 'item_add', uuid, temp_id: uuid, args: { content: 'probe sync uuid', parent_id: syncParent, child_order: 1 } }] }
  const mapped = (answer: Answer) => ((answer.body as { temp_id_mapping?: Record<string, string> } | null)?.temp_id_mapping ?? {})[uuid]
  const once = await send('4 repeated item_add, same uuid', 'POST', '/sync', command)
  const again = await send('4 repeated item_add, same uuid', 'POST', '/sync', command)
  const children = (await listAll<Task>(client, `/tasks?parent_id=${syncParent}`)).filter(t => t.content === 'probe sync uuid').length
  notes.push(`check 4: answers ${once.status} and ${again.status}; same id mapped: ${mapped(once) !== undefined && mapped(once) === mapped(again)}; children with that content under the parent: ${children} (1 = Todoist ran the command once)`)

  // 5. The restore create (#1029): a top-level item_add due today, sent twice with the same uuid and temp_id, then the
  // task is deleted and the same command is sent a third time (what a restore retry meets when the user deleted the copy)
  const restoreUuid = randomUUID()
  const restoreCommand = { commands: [{ type: 'item_add', uuid: restoreUuid, temp_id: restoreUuid, args: { content: 'probe restore uuid', project_id: projectId, due: { string: 'today' } } }] }
  const restoreMapped = (answer: Answer) => ((answer.body as { temp_id_mapping?: Record<string, string> } | null)?.temp_id_mapping ?? {})[restoreUuid]
  const countRestored = async () => (await listAll<Task>(client, `/tasks?project_id=${projectId}`)).filter(t => t.content === 'probe restore uuid').length
  const made = await send('5 restore item_add, same uuid', 'POST', '/sync', restoreCommand)
  const madeAgain = await send('5 restore item_add, same uuid', 'POST', '/sync', restoreCommand)
  const restoredId = restoreMapped(made)
  const liveOnce = await countRestored()
  const read = await send('5 restore item_add, same uuid', 'GET', `/tasks/${restoredId}`)
  const dueSet = Boolean((read.body as { due?: { date?: string } | null } | null)?.due?.date)
  await send('5 restore item_add, same uuid', 'DELETE', `/tasks/${restoredId}`)
  const afterDelete = await send('5 restore item_add, same uuid', 'POST', '/sync', restoreCommand)
  const readDeleted = await send('5 restore item_add, same uuid', 'GET', `/tasks/${restoredId}`)
  const liveAfter = await countRestored()
  notes.push(`check 5: answers ${made.status} and ${madeAgain.status}; same id mapped: ${restoredId !== undefined && restoredId === restoreMapped(madeAgain)}; tasks with that content: ${liveOnce} (1 = Todoist ran the command once); due date set: ${dueSet}; after the delete the repeat answered ${afterDelete.status}, mapped to the deleted id: ${restoreMapped(afterDelete) === restoredId}; reading that id answered ${readDeleted.status}${readDeleted.status === 200 ? ` (is_deleted: ${String((readDeleted.body as { is_deleted?: boolean }).is_deleted)})` : ''}; tasks with that content now: ${liveAfter} (0 = the repeat made nothing)`)

  // 6. The settle of a deleted row's create (#1065): the sub task item_add is repeated under its uuid with other args
  // (no child_order, another content: the row is gone, so kan-do no longer knows its position), the child it maps to is
  // deleted. Does Todoist still answer with the first child and make nothing?
  const settleParent = idOf(await send('6 settle replay, other args', 'POST', '/tasks', { content: 'probe settle parent', project_id: projectId }))
  const settleUuid = randomUUID()
  const settleMapped = (answer: Answer) => ((answer.body as { temp_id_mapping?: Record<string, string> } | null)?.temp_id_mapping ?? {})[settleUuid]
  const original = await send('6 settle replay, other args', 'POST', '/sync', { commands: [{ type: 'item_add', uuid: settleUuid, temp_id: settleUuid, args: { content: 'probe settle uuid', parent_id: settleParent, child_order: 1 } }] })
  const replay = await send('6 settle replay, other args', 'POST', '/sync', { commands: [{ type: 'item_add', uuid: settleUuid, temp_id: settleUuid, args: { content: 'Untitled', parent_id: settleParent } }] })
  const settleChildren = (await listAll<Task>(client, `/tasks?parent_id=${settleParent}`)).length
  const settledId = settleMapped(replay)
  const removed = settledId === undefined ? undefined : await send('6 settle replay, other args', 'DELETE', `/tasks/${settledId}`)
  const leftChildren = (await listAll<Task>(client, `/tasks?parent_id=${settleParent}`)).length
  notes.push(`check 6: answers ${original.status} and ${replay.status}; replay mapped to the first child: ${settledId !== undefined && settledId === settleMapped(original)}; children after the replay: ${settleChildren} (1 = the replay made nothing); delete answered ${removed?.status ?? 'not sent'}; children left: ${leftChildren} (0 = settled)`)
  return { steps, notes }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface Deps { security: Security; fetch: Fetch; out: (line: string) => void }

export async function run(argv: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { label: { type: 'string', default: 'default' }, scenario: { type: 'string', default: 'board' }, all: { type: 'boolean', default: false } },
  })
  const [command, arg] = positionals
  if (!['reset', 'seed', 'inspect', 'probe', 'teardown'].includes(command ?? '')) {
    throw new SandboxError('Usage: todoist-sandbox <reset|seed <scenario>|inspect|probe|teardown> [--label <l>] [--scenario <s>] [--all]')
  }
  const { token, account } = readCredentials(deps.security)
  try {
    const client = createClient(token, deps.fetch)
    const sandbox = await assertSandbox(client, account, token)
    const label = command === 'probe' ? 'probe' : values.label
    const own = sandbox.filter(p => p.name === projectName(label))
    if (command === 'reset' || command === 'probe') {
      await deleteProjects(client, own)
      const id = await createProject(client, label)
      if (command === 'probe') {
        try {
          const { steps, notes } = await probe(client, id)
          deps.out(JSON.stringify(steps, null, 2))
          for (const note of notes) deps.out(note)
        } finally {
          await deleteProjects(client, [{ id, name: projectName(label) }])
        }
      } else {
        deps.out(`reset ${projectName(label)}: ${await seedProject(client, id, values.scenario)} tasks (${values.scenario})`)
      }
    } else if (command === 'seed') {
      if (!own[0]) throw new SandboxError(`No project "${projectName(label)}": run reset first.`)
      deps.out(`seeded ${await seedProject(client, own[0].id, arg ?? values.scenario)} tasks`)
    } else if (command === 'inspect') {
      if (!own[0]) throw new SandboxError(`No project "${projectName(label)}": run reset first.`)
      const tasks = await listAll<Task>(client, `/tasks?project_id=${own[0].id}`)
      deps.out(JSON.stringify(tasks.map(t => ({ id: t.id, content: t.content, parent: t.parent_id ?? null, order: t.child_order ?? null, checked: t.checked ?? false })), null, 2))
    } else {
      const doomed = values.all ? sandbox : own
      await deleteProjects(client, doomed)
      deps.out(`removed ${doomed.length} sandbox project(s)`)
    }
  } catch (error) {
    if (error instanceof SandboxError) throw new SandboxError(scrub(error.message, token), error.exitCode)
    throw new SandboxError(scrub(error instanceof Error ? error.message : String(error), token))
  }
}

async function main() {
  const fetchImpl: Fetch = (url, init) => fetch(url, init)
  try {
    await run(process.argv.slice(2), { security: realSecurity, fetch: fetchImpl, out: line => console.log(line) })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(error instanceof SandboxError ? error.exitCode : 1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
