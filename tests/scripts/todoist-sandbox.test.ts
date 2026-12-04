// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertSandbox,
  tokenShape,
  createClient,
  KEYCHAIN_SERVICE,
  readCredentials,
  run,
  SandboxError,
  scrub,
  SCENARIOS,
  shapeOf,
} from '~/scripts/todoist-sandbox.mts'
import type { Fetch, Security } from '~/scripts/todoist-sandbox.mts'

const TOKEN = 'fake-sandbox-token-for-tests'
const ACCOUNT = 'sandbox+kando@example.com'

const keychain = (): Security => args => {
  if (args.includes('-w')) return `${TOKEN}\n`
  return `keychain: "login.keychain-db"\nattributes:\n    "acct"<blob>="${ACCOUNT}"\n    "svce"<blob>="${KEYCHAIN_SERVICE}"\n`
}
const missingKeychain: Security = () => { throw Object.assign(new Error('not found'), { status: 44 }) }

interface Call { method: string; path: string; body?: unknown; headers: Record<string, string> }

/** A fake Todoist: projects and tasks in memory, every call recorded. */
function fakeTodoist(opts: { email?: string; projects?: { id: string; name: string; inbox_project?: boolean }[] } = {}) {
  const calls: Call[] = []
  const projects = opts.projects ?? [{ id: 'p-inbox', name: 'Inbox', inbox_project: true }]
  const tasks: Record<string, unknown>[] = []
  const synced = new Map<string, { tempId: string; id: string }>()
  let n = 0
  const fetchImpl: Fetch = async (url, init) => {
    const path = url.replace('https://api.todoist.com/api/v1', '')
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method: init.method, path, body, headers: init.headers })
    const reply = (status: number, data: unknown = null) => ({ status, text: async () => (data === null ? '' : JSON.stringify(data)) })
    if (path === '/user') return reply(200, { email: opts.email ?? ACCOUNT })
    if (path.startsWith('/projects') && init.method === 'GET') return reply(200, { results: projects, next_cursor: null })
    if (path === '/projects' && init.method === 'POST') { const p = { id: `p${++n}`, name: body.name }; projects.push(p); return reply(200, p) }
    if (path.startsWith('/projects/') && init.method === 'DELETE') { projects.splice(projects.findIndex(p => path.endsWith(p.id)), 1); return reply(204) }
    if (path === '/tasks' && init.method === 'POST') { const t = { id: `t${++n}`, ...body }; tasks.push(t); return reply(200, t) }
    if (path === '/sync' && init.method === 'POST') {
      // Todoist runs a command uuid once (#1028): a repeat answers with the first mapping when its temp_id is the same
      const [command] = body.commands as { uuid: string; temp_id: string; args: Record<string, unknown> }[]
      let run = synced.get(command!.uuid)
      if (!run) { run = { tempId: command!.temp_id, id: `t${++n}` }; synced.set(command!.uuid, run); tasks.push({ id: run.id, ...command!.args }) }
      return reply(200, { sync_status: { [command!.uuid]: 'ok' }, temp_id_mapping: run.tempId === command!.temp_id ? { [run.tempId]: run.id } : {} })
    }
    if (path.startsWith('/tasks?')) return reply(200, { results: tasks, next_cursor: null })
    if (/\/tasks\/\w+/.test(path)) return reply(200, { id: 'x', checked: true })
    return reply(404, { error: 'unexpected' })
  }
  return { fetchImpl, calls, projects, tasks }
}

describe('readCredentials', () => {
  it('reads the token and the lower-cased account from the Keychain', () => {
    expect(readCredentials(keychain())).toEqual({ token: TOKEN, account: ACCOUNT })
  })

  it('never passes the secret anywhere but the -w call', () => {
    const seen: string[][] = []
    readCredentials(args => { seen.push(args); return keychain()(args) })
    expect(seen).toHaveLength(2)
    expect(seen.filter(a => a.includes('-w'))).toHaveLength(1)
    expect(JSON.stringify(seen)).not.toContain(TOKEN)
  })

  it('a missing item is a setup error (exit 2) that names the exact security command', () => {
    const error = (() => { try { readCredentials(missingKeychain) } catch (e) { return e as SandboxError } })()
    expect(error).toBeInstanceOf(SandboxError)
    expect(error!.exitCode).toBe(2)
    expect(error!.message).toContain(`security add-generic-password -s ${KEYCHAIN_SERVICE}`)
    expect(error!.message).toMatch(/-w\s*$|-w\n|-w`/m)
  })

  it('an item without an email account is rejected', () => {
    const noEmail: Security = args => (args.includes('-w') ? `${TOKEN}\n` : '"acct"<blob>="kan-do"')
    expect(() => readCredentials(noEmail)).toThrow(/email as its account/)
  })
})

describe('scrub and shapeOf', () => {
  it('replaces every occurrence of the token', () => {
    expect(scrub(`a ${TOKEN} b ${TOKEN}`, TOKEN)).toBe('a *** b ***')
  })
  it('shows keys and counts, never values', () => {
    expect(shapeOf({ b: 'secret', a: 1 })).toBe('{a,b}')
    expect(shapeOf([1, 2])).toBe('array(2)')
    expect(shapeOf(null)).toBe('null')
  })
})

describe('assertSandbox', () => {
  it('passes for the Inbox plus sandbox projects and returns the sandbox ones', async () => {
    const todoist = fakeTodoist({ projects: [{ id: 'i', name: 'Inbox', inbox_project: true }, { id: 's', name: 'kan-do sandbox · default' }] })
    const found = await assertSandbox(createClient(TOKEN, todoist.fetchImpl), ACCOUNT, TOKEN)
    expect(found.map(p => p.id)).toEqual(['s'])
  })

  it('refuses an account with a foreign project, before any write', async () => {
    const todoist = fakeTodoist({ projects: [{ id: 'i', name: 'Inbox', inbox_project: true }, { id: 'w', name: 'Work' }] })
    await expect(assertSandbox(createClient(TOKEN, todoist.fetchImpl), ACCOUNT, TOKEN)).rejects.toThrow(/not sandbox projects/)
    expect(todoist.calls.every(c => c.method === 'GET')).toBe(true)
  })

  it('refuses a token that belongs to another email', async () => {
    const todoist = fakeTodoist({ email: 'me@real.example' })
    await expect(assertSandbox(createClient(TOKEN, todoist.fetchImpl), ACCOUNT, TOKEN)).rejects.toThrow(/different account/)
  })
})

describe('run', () => {
  const deps = (todoist: ReturnType<typeof fakeTodoist>, security: Security = keychain()) => {
    const out: string[] = []
    return { out, deps: { security, fetch: todoist.fetchImpl, out: (l: string) => out.push(l) } }
  }

  it('without the Keychain item no request is sent', async () => {
    const todoist = fakeTodoist()
    const { deps: d } = deps(todoist, missingKeychain)
    await expect(run(['reset'], d)).rejects.toMatchObject({ exitCode: 2 })
    expect(todoist.calls).toHaveLength(0)
  })

  it('reset rebuilds only its own project and seeds the scenario with sub tasks', async () => {
    const todoist = fakeTodoist({ projects: [{ id: 'i', name: 'Inbox', inbox_project: true }, { id: 'old', name: 'kan-do sandbox · default' }, { id: 'other', name: 'kan-do sandbox · pr-1' }] })
    const { deps: d, out } = deps(todoist)
    await run(['reset', '--scenario', 'board'], d)
    const deleted = todoist.calls.filter(c => c.method === 'DELETE').map(c => c.path)
    expect(deleted).toEqual(['/projects/old'])
    expect(todoist.projects.map(p => p.id)).toContain('other')
    expect(todoist.tasks.some(t => t.parent_id)).toBe(true)
    expect(out[0]).toContain('reset kan-do sandbox · default')
  })

  it('a guard failure stops before any write', async () => {
    const todoist = fakeTodoist({ projects: [{ id: 'i', name: 'Inbox', inbox_project: true }, { id: 'w', name: 'Private' }] })
    await expect(run(['reset'], deps(todoist).deps)).rejects.toThrow(/Refused/)
    expect(todoist.calls.some(c => c.method !== 'GET')).toBe(false)
  })

  it('no error or output carries the token, and every call sends it only as the bearer header', async () => {
    const todoist = fakeTodoist()
    const base = todoist.fetchImpl
    todoist.fetchImpl = async (url, init) => { if (init.method === 'POST' && url.endsWith('/projects')) throw new Error(`boom ${init.headers.Authorization}`); return base(url, init) }
    const { deps: d, out } = deps(todoist)
    const error = (await run(['reset'], d).then(() => new Error('did not fail'), e => e)) as Error
    expect(error.message).not.toContain(TOKEN)
    expect(out.join('')).not.toContain(TOKEN)
    for (const call of todoist.calls) {
      expect(call.path).not.toContain(TOKEN)
      expect(JSON.stringify(call.body ?? '')).not.toContain(TOKEN)
    }
  })

  it('probe sends the same X-Request-Id twice, prints shapes and removes its project', async () => {
    const todoist = fakeTodoist()
    const { deps: d, out } = deps(todoist)
    await run(['probe'], d)
    const withId = todoist.calls.filter(c => c.headers['X-Request-Id'])
    expect(withId).toHaveLength(2)
    expect(withId[0]!.headers['X-Request-Id']).toBe(withId[1]!.headers['X-Request-Id'])
    expect(out.join('\n')).toContain('"2 repeated create, same X-Request-Id"')
    expect(out.join('\n')).not.toContain(TOKEN)
    expect(todoist.projects.map(p => p.name)).toEqual(['Inbox'])
  })

  it('every scenario names tasks and none is empty by accident', () => {
    expect(SCENARIOS.empty).toEqual([])
    expect(SCENARIOS.board!.some(t => t.children?.length)).toBe(true)
    expect(SCENARIOS.edge!.some(t => t.done)).toBe(true)
  })
})

describe('the script file', () => {
  it('starts under plain Node (type stripping) and answers a bad command with the usage, without touching the Keychain', () => {
    const result = spawnSync('node', ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', resolve(__dirname, '../../scripts/todoist-sandbox.mts'), 'bogus'], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage: todoist-sandbox')
  })
})

describe('assertSandbox answers', () => {
  const answering = (status: number): Fetch => async () => ({ status, text: async () => '' })
  it('a 401 means the token was refused (exit 2); a 429 or 500 is a retry later (exit 1)', async () => {
    await expect(assertSandbox(createClient(TOKEN, answering(401)), ACCOUNT, TOKEN)).rejects.toMatchObject({ exitCode: 2 })
    await expect(assertSandbox(createClient(TOKEN, answering(429)), ACCOUNT, TOKEN)).rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining('try again later') })
  })
  it('a 401 names the stored token shape (length, hex) and never its value', async () => {
    await expect(assertSandbox(createClient(TOKEN, answering(401)), ACCOUNT, TOKEN)).rejects.toThrow(/stored token: 28 characters, not all hex; a Todoist API token is 40 hex characters/)
    await expect(assertSandbox(createClient(TOKEN, answering(401)), ACCOUNT, TOKEN)).rejects.not.toThrow(TOKEN)
  })
})

describe('tokenShape', () => {
  it('counts characters and tells hex from not hex, without the value', () => {
    expect(tokenShape('a'.repeat(40))).toBe('40 characters, hex; a Todoist API token is 40 hex characters')
    expect(tokenShape('xyz')).toContain('3 characters, not all hex')
    expect(tokenShape('xyz')).not.toContain('xyz')
  })
})

describe('probe', () => {
  it('check 4 sends one item_add twice with the same uuid and temp_id and notes one child and the same mapping (#1028)', async () => {
    const todoist = fakeTodoist()
    const out: string[] = []
    await run(['probe'], { security: keychain(), fetch: todoist.fetchImpl, out: line => out.push(line) })
    const syncs = todoist.calls.filter(c => c.path === '/sync' && (c.body as { commands: { args: { content: string } }[] }).commands[0]!.args.content === 'probe sync uuid')
    expect(syncs).toHaveLength(2)
    const [first, repeat] = syncs.map(c => (c.body as { commands: Record<string, unknown>[] }).commands[0]!)
    expect(first).toMatchObject({ type: 'item_add', args: { content: 'probe sync uuid', child_order: 1 } })
    expect(first!.uuid).toBe(first!.temp_id)
    expect(repeat).toEqual(first)
    expect(out.join('\n')).toContain('"4 repeated item_add, same uuid"')
    expect(out.join('\n')).toContain('check 4: answers 200 and 200; same id mapped: true; children with that content under the parent: 1')
  })

  it('check 5 sends the restore item_add (top level, due today) twice, deletes the task and sends it a third time (#1029)', async () => {
    const todoist = fakeTodoist()
    const out: string[] = []
    await run(['probe'], { security: keychain(), fetch: todoist.fetchImpl, out: line => out.push(line) })
    const syncs = todoist.calls.filter(c => c.path === '/sync' && (c.body as { commands: { args: { content: string } }[] }).commands[0]!.args.content === 'probe restore uuid')
    expect(syncs).toHaveLength(3)
    const commands = syncs.map(c => (c.body as { commands: Record<string, unknown>[] }).commands[0]!)
    expect(commands[0]).toMatchObject({ type: 'item_add', args: { due: { string: 'today' } } })
    expect(commands[0]!.args).not.toHaveProperty('parent_id')
    expect(commands[0]!.uuid).toBe(commands[0]!.temp_id)
    expect(commands[1]).toEqual(commands[0])
    expect(commands[2]).toEqual(commands[0])
    const between = todoist.calls.slice(todoist.calls.indexOf(syncs[1]!), todoist.calls.indexOf(syncs[2]!)).map(c => c.method)
    expect(between).toContain('DELETE')
    expect(out.join('\n')).toContain('"5 restore item_add, same uuid"')
    expect(out.join('\n')).toMatch(/check 5: answers 200 and 200; same id mapped: true; tasks with that content: 1 /)
  })

  it('check 6 repeats a sub task item_add under its uuid with other args and deletes the child it maps to (#1065)', async () => {
    const todoist = fakeTodoist()
    const out: string[] = []
    await run(['probe'], { security: keychain(), fetch: todoist.fetchImpl, out: line => out.push(line) })
    const contentOf = (c: { body?: unknown }) => (c.body as { commands: { args: { content: string } }[] }).commands[0]!.args.content
    const syncs = todoist.calls.filter(c => c.path === '/sync' && ['probe settle uuid', 'Untitled'].includes(contentOf(c)))
    expect(syncs).toHaveLength(2)
    const [first, replay] = syncs.map(c => (c.body as { commands: Record<string, unknown>[] }).commands[0]!)
    expect(replay!.uuid).toBe(first!.uuid)
    expect(replay!.args).not.toHaveProperty('child_order')
    expect(todoist.calls.slice(todoist.calls.indexOf(syncs[1]!) + 1).some(c => c.method === 'DELETE')).toBe(true)
    expect(out.join('\n')).toContain('"6 settle replay, other args"')
    // The fake lists every task for any `parent_id`, so the child counts are only meaningful against the real API
    expect(out.join('\n')).toMatch(/check 6: answers 200 and 200; replay mapped to the first child: true; .*delete answered 200/)
  })

  it('reorders with child_order, as the SDK sends it', async () => {
    const todoist = fakeTodoist()
    await run(['probe'], { security: keychain(), fetch: todoist.fetchImpl, out: () => {} })
    expect(todoist.calls.some(c => c.body && (c.body as Record<string, unknown>).child_order === 2)).toBe(true)
  })
})
