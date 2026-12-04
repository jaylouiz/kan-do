# Todoist without touching real data (agents, #1018)

Todoist logic and error paths are tested against a mocked `@todoist/sdk` (Vitest). What real Todoist answers (request
shapes, repeated creates, closing an already closed task) needs the sandbox: a separate Todoist test account that agents
may write to freely.

```bash
npm run todoist:sandbox -- reset [--scenario board|empty|edge] [--label default]  # delete + rebuild "kan-do sandbox · <label>", seed it
npm run todoist:sandbox -- seed <scenario> [--label default]                       # add a scenario to the existing project
npm run todoist:sandbox -- inspect [--label default]                               # compact JSON of the open tasks: what did kan-do write?
npm run todoist:sandbox -- probe                                                   # the live checks of #991, #1028, #1029 and #1065
npm run todoist:sandbox -- teardown [--label default | --all]
```

`probe` works in its own project (`kan-do sandbox · probe`, removed afterwards) and prints per request its method, path,
body keys and the answer's status and body keys, never values: (1) close a sub task whose parent is already closed,
(2) create twice with the same `X-Request-Id` and count the tasks (Todoist ignores it: two tasks), (3) add, rename,
reorder, tick, reopen and delete a sub task, then close the deleted one, (4) send one Sync API `item_add` twice with the
same `uuid` and `temp_id` and count the children (Todoist runs it once and maps the repeat to the same id: how kan-do
creates a sub task, #1028), (5) send the restore's top-level `item_add` (due today) twice with the same `uuid`, delete
the task and send it a third time, noting what Todoist maps the repeat to and whether it creates anything (how kan-do
restores a task Todoist deleted, #1029), (6) send a sub task `item_add`, repeat it under the same `uuid` with other
args (no `child_order`, another content) and delete the child it maps to (how kan-do settles a row deleted while its
create was in doubt, #1065). The script calls `https://api.todoist.com/api/v1` with `fetch`, not the SDK, so raw
answers show.

## Safety

- The token is read in memory from the macOS Keychain (`security find-generic-password -s kan-do-todoist-sandbox -w`,
  ADR 007) and never appears in an argument, URL, file or output (every error is scrubbed).
- Before every command: `GET /user` must return the email stored as the Keychain item's account, and the account may hold
  no project except the Inbox and `kan-do sandbox · <label>`. A real account has other projects, so a wrong token refuses
  itself (exit 1, nothing written). Writes touch only sandbox-named projects.
- Missing item or a refused token: exit 2 with the setup steps; the agent stops and hands it to the user.

## One-time setup (user)

1. Create a **separate** free Todoist account (not your own), e.g. with a `+alias` mail address. Delete the onboarding projects Todoist adds to a new account (the guard refuses any project besides the Inbox and `kan-do sandbox · …`).
2. Todoist → Settings → Integrations → Developer → copy the API token.
3. Store it; `security` prompts for the secret, so it never goes on the command line (`-w` last):
   ```bash
   security add-generic-password -s kan-do-todoist-sandbox -a '<test account email>' -w
   ```
   (`-U` replaces an existing item.)
4. Allow agents to run it without prompts (user decision, agents may not edit their own permissions): add
   `"Bash(npm run todoist:sandbox *)"` to `permissions.allow` in `.claude/settings.json`.

## Limits

`inspect` lists open tasks only (Todoist's task list omits completed ones); `probe` reads the closed state back. The
sandbox is not wired into the app (`/tasks?seed=…`): the token would have to reach the browser.
