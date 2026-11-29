// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ALLOWED, problems, strip } from '../../scripts/tauri-dev-check.mjs'

/** #933: the line classifier of `npm run desktop:check`. The lines are the user's `npm run tauri:dev` terminal (v0.23.0). */

const USER_TERMINAL = [
  'Compiling app v0.23.0 (/Users/someone/kan-do/src-tauri)',
  'warning: function `data_settled` is never used',
  '   --> src/identifier_migration.rs:446:4',
  'warning: `app` (lib) generated 1 warning',
  'Finished `dev` profile [unoptimized + debuginfo] target(s) in 1.64s',
  '[2026-11-29][12:44:44][app_lib][INFO] secrets: Keychain service io.github.jaylouiz.kan-do.dev',
  '× TypeError: Importing a module script failed.',
  '[2026-11-29][12:44:50][app_lib::overlay][INFO] overlay: sync (enabled true, task true)',
  '[2026-11-29][12:44:50][tauri_runtime_wry][DEBUG] web content process terminated',
  '[2026-11-29][12:44:50][app_lib::overlay][INFO] overlay: corner mask applied',
]

describe('scripts/tauri-dev-check.mjs', () => {
  it('flags the dead-code warning, the module TypeError and the terminated web content process; info lines pass', () => {
    expect(problems(USER_TERMINAL)).toEqual([
      'warning: function `data_settled` is never used',
      'warning: `app` (lib) generated 1 warning',
      '× TypeError: Importing a module script failed.',
      '[2026-11-29][12:44:50][tauri_runtime_wry][DEBUG] web content process terminated',
    ])
  })

  it('flags app log warnings and errors, panics, a compile error, dev server warnings and runtime dependency discovery', () => {
    const lines = [
      '[2026-11-29][12:44:50][app_lib::overlay][WARN] overlay: corner mask skipped (no layer)',
      '[2026-11-29][12:44:50][app_lib][ERROR] reload after the web content process terminated failed: x',
      "thread 'main' panicked at src/lib.rs:10:5:",
      'error[E0425]: cannot find value `x` in this scope',
      ' WARN  Something new the dev server says',
      'ℹ Vite discovered new dependencies at runtime:',
    ]
    expect(problems(lines)).toEqual(lines)
  })

  it('lets the known-harmless dev server lines pass, each with a reason', () => {
    const lines = [
      ' ERROR  (node:1) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file:///x/nuxt.config.ts?_1 is not specified',
      ' WARN  Duplicated imports "TaskStatus", the one from "/x/types/task.ts" has been ignored',
      ' WARN  [console.warn] [NUXT_E4007] Your project has layouts but the <NuxtLayout /> component has not been used.',
    ]
    expect(problems(lines)).toEqual([])
    for (const [, reason] of ALLOWED) expect(reason.length).toBeGreaterThan(20)
  })

  it('reads the output without colour codes, a carriage return as a line break', () => {
    expect(strip('\u001b[1m\u001b[33mwarning\u001b[0m: x\rnext')).toBe('warning: x\nnext')
  })
})
