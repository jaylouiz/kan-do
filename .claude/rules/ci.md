---
paths:
  - ".github/workflows/**"
  - "scripts/ci-e2e-plan.mjs"
  - ".githooks/**"
  - "worker/**"
  - "wrangler.jsonc"
---
# CI: the GitHub workflow

What a PR runs and the local gate: root `CLAUDE.md` "CI".

- `.github/workflows/ci.yml`: a push to `main` and a manual run (`gh workflow run ci.yml`) run every E2E spec over 8 shards in Playwright's image (`plan` + `e2e`). PR E2E is off by owner decision (2026-11-12, alpha): to turn it back on, drop the `if` on the `plan` job (`scripts/ci-e2e-plan.mjs` still selects the gate's specs). Docs-only changes skip; read-only, no secrets; actions pinned by SHA.
- `git config core.hooksPath .githooks` (the maintainer's checkout) checks every push at the testing mode (`.githooks/pre-push`, `tests/config/pre-push-hook.test.ts`).

## Cloudflare (the public instance, #279, ADR 021)

Worker `kando` (`wrangler.jsonc`, `worker/`) runs released versions only (#946): Workers Builds deploys its branch `production`, which `.github/workflows/deploy-web.yml` moves to a released tag (`scripts/web-deploy-rule.mjs`: below 1.0 beta and stable, from 1.0 stable; a manual run deploys any version). `main` deploys to the dev instance `kando-dev` (`env.dev`, `npm run build:cloudflare:dev`, Cloudflare Access, `GATE: "access"` checks the Access token in `worker/access.ts`). Both are dashboard connections, no token in the repository. `tests/config/cloudflare-deploy.test.ts` holds the deployed gate (`cloudflare.deployConfig: false`, `scripts/check-cloudflare-bundle.mjs`); reproduce the CI path with `WORKERS_CI=1 npm run build:cloudflare`. Worker tests: `worker/*.test.ts`; `npm run typecheck` includes `tsc -p worker`.

- `GATE_SECRET` lives in Cloudflare only: never write it into an issue, PR, commit, log or ledger. `vars.GATE` is `"on"` in `wrangler.jsonc` and nowhere else.
- Pitfalls: the build image's npm must match the lockfile's (`packageManager`); of other branches only `proto/*` builds (a gated Preview, `scripts/workers-preview.mjs`); `compatibility_date` must not be newer than the pinned `wrangler`'s workerd.
- Web CSP (`worker/csp.ts`, hashes from `scripts/csp-hashes.mjs`): a change to the shell's inline scripts shows in `tests/config/web-csp.test.ts` (run it after `npm run build:cloudflare`); a new host needs `connect-src` in `worker/csp.ts` and `worker/csp.test.ts`.
