# Sprint (issue-workflow profile partial)

<!-- Full text of the profile section "Sprint" (`.claude/issue-workflow.md`); read when: a sprint build, merge or hardening
     (agent-workflow `reference/sprint.md`). Epic #957; checks #955, hardening #956. The scope of the lighter checks is the
     user's decision of 2026-12-01 and limited to `next`. -->

## Integration branch

`next`: created from `main` at each sprint start by the coordinator (ref commands only), deleted on origin by the
hardening merge. It never deploys: CI pushes run on `main` only (`.github/workflows/ci.yml`), releases on tags, and Workers
Builds builds only `production` and `proto/*` (`scripts/workers-preview.mjs` `branchKind`; the dev instance has
non-production builds off, ADR 021). `tests/config/sprint-profile.test.ts` keeps these facts and the name in step.

## Light checks

How the hooks tell a sprint branch: `scripts/sprint-base.mjs` (header) prints `next` while `origin/next` exists, for a branch
whose `branch.<b>.gh-merge-base` is `next` or that holds a commit only `origin/next` has; anything else, and `next` itself,
is `main`. A sprint build may set `git config branch.<b>.gh-merge-base next` right after `git reset --keep origin/next` (then
`gh pr create` defaults to `next` too); without it the first builds of a sprint, while `next` still equals `main`, get the
full checks.

| Check | Sprint branch / PR into `next` | Everything else |
|---|---|---|
| Stop hook, pre-push hook | `lint:ci`, `typecheck`, `design:detect`, `vitest run --changed origin/next`; no rendered scan; both testing modes | unchanged (testing mode) |
| pre-merge E2E gate | tier `sprint`: `smoke` + touched specs + the `E2E-specs:` line (`sprint` in `.claude/hooks/e2e-gate.json`); docs-only skip and `E2E_GATE=full` as always | unchanged |
| PR body (`wf_pr_body_check`) | a line-leading `Sprint: next`: `E2E-specs:` against `origin/next`, `Pattern:` lines required, no `## Design review` | unchanged |
| GitHub CI | the PR's `quality` job (`gh pr checks` before the sprint merge) | unchanged |

Tests a sprint build writes: logic with a branch, and the profile's "Risk areas"; the rest of the cases go under the PR's
`## Deferred to hardening`.

## Deferred to hardening

Rendered Impeccable scan and the design gate (`/impeccable critique`), visual baselines, ARIA state snapshots, screenshots
at 390px and other viewports, the copy pass, the code review, the remaining test cases, migrations of persisted shapes.

## Test build

`npm run next:install` from the main checkout (`run_in_background`, `timeout: 7200000`): builds `origin/next` in its own
cached worktree and installs Kan-do Next; detached, a macOS notification says "Next build N ready" or names the first
error. A cold build (no Cargo cache) takes the longest; `docs/release.md` "Kan-do Next".

## Hardening checklist

One run per sprint, normally without the user, ending in one PR `next` → `main` (agent-workflow "Hardening" is the loop;
these are kan-do's steps, in order):

1. **Where**: on `next` itself (`spec.sh harden --branch next`). A hardening branch off `next` first sets
   `git config branch.<b>.gh-merge-base main`, so the hooks run the full set (`scripts/sprint-base.mjs`).
2. **Revert, then update**: revert the squash commits of the issues the user dropped (tracker rows `dropped`, their PRs
   in `gh pr list --base next --state merged`), then `git merge origin/main`.
3. **Deferred items**: collect every merged sprint PR's `## Deferred to hardening`
   (`gh pr list --base next --state merged --json number,body`) and work each one off.
4. **Full verification**, `quality` whatever `.claude/testing-mode` says (`.claude/issue-workflow/verification.md`): tests
   for all cases of each accepted issue, regression tests, `npx vitest run tests/config`, `npm run verify`.
5. **UI**: screenshots desktop + 390px (profile "Screenshots"), `visual-regression` baselines on the production build,
   the rendered Impeccable scan and ARIA state snapshots (`tests/e2e/design-detect.spec.ts`,
   `tests/e2e/state-structure.spec.ts`), the design gate of the profile's "Design quality".
6. **Copy**: the `copy-writer` pass over every new or changed key; new terms stay `proposed`.
7. **Persisted shapes**: find every change (`git diff origin/main...HEAD -- store/ composables/ lib/dataStorage.ts
   'utils/dataFile/**' src-tauri/` and `PERSISTED_KEYS`) and give each a migration or a backward-compatible read for the
   real app, covered by a test that loads the old shape (`.claude/rules/persistence.md`). Kan-do Next's data was
   disposable; the real app's is not.
8. **Review and gate**: the review route of a lead, and the E2E gate tier for the whole `next` → `main` diff
   (`gh pr view <pr> --json files,body,baseRefName,headRefOid | node scripts/e2e-gate.mjs`, every selected spec on the
   `E2E-specs:` line; the base is `main`, so the full tiers apply).
9. **Hardening rule**: fix only what changes no visible behaviour. A changed flow, text, state or look is one decision
   request on the sprint tracker, never a silent fix.
