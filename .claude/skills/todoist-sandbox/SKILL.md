---
name: todoist-sandbox
description: Check kan-do's Todoist writes against the real Todoist API without touching real data - seed and reset projects in a separate test account, inspect what kan-do wrote, and run the live probe (tick a sub task while the parent is done, a repeated create with the same X-Request-Id, the sub task run-through, a repeated Sync item_add with the same uuid). Use when a Todoist-touching change needs real API answers beyond the mocked SDK in unit tests.
---

# Todoist sandbox

The source of every command and the one-time setup is `docs/testing/todoist-sandbox.md`. Unit tests against the mocked
`@todoist/sdk` cover logic and error paths; this skill is for what real Todoist answers.

1. Reset your own project (a `--label` per worktree when agents work in parallel):
   `npm run todoist:sandbox -- reset --label <label>` (scenarios: `--scenario board|empty|edge`).
2. See what kan-do wrote: `npm run todoist:sandbox -- inspect --label <label>`.
3. Live checks: `npm run todoist:sandbox -- probe` prints each request's method, path, body keys and the status and body
   keys Todoist answered. Note them on the issue (request shapes and answers, no token).
4. Tear down: `npm run todoist:sandbox -- teardown --label <label>`.
   Run each as a plain command (no `cd … &&` prefix) so the allow rule matches.

The token lives only in the macOS Keychain and is never in a command, URL, file or transcript: never read it yourself
(`security … -w`), never put it anywhere. The scripts refuse any account that is not the sandbox (other email than the
Keychain item's, or any project besides the Inbox and `kan-do sandbox · <label>`): never work around a refusal, never
point them at the user's own Todoist.

Exit 2 = setup missing (no Keychain item, or the token was refused): stop and tell the user; the one-time setup is theirs.
