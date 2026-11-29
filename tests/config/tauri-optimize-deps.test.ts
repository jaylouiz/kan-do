import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// #933: a `@tauri-apps/*` module is imported only where a desktop window runs, so Vite's dev server never finds it in a
// browser and discovers it at runtime inside `tauri dev`: it re-bundles, reloads both windows, and WebKit logs
// "TypeError: Importing a module script failed." for the import the reload cut off. `nuxt.config.ts`
// `vite.optimizeDeps.include` must name every one the app imports.

const root = resolve(__dirname, '../..')
const SKIP_DIRS = new Set(['node_modules', 'src-tauri', 'tests', 'docs', 'release-notes', 'public', 'scripts'])
const TAURI_IMPORT = /['"](@tauri-apps\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)['"]/g

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) sources(path, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(path)
  }
  return out
}

describe('Tauri modules are pre-bundled for the dev server (#933)', () => {
  it('every @tauri-apps module the app imports is in vite.optimizeDeps.include', () => {
    const imported = new Set<string>()
    for (const file of sources(root)) {
      if (file === join(root, 'nuxt.config.ts')) continue
      for (const match of readFileSync(file, 'utf8').matchAll(TAURI_IMPORT)) imported.add(match[1]!)
    }
    const config = readFileSync(join(root, 'nuxt.config.ts'), 'utf8')
    const include = /optimizeDeps:\s*\{[\s\S]*?include:\s*\[([\s\S]*?)\]/.exec(config)?.[1] ?? ''
    const listed = new Set([...include.matchAll(/'([^']+)'/g)].map(match => match[1]!))
    expect(imported.size).toBeGreaterThan(0)
    expect([...imported].filter(name => !listed.has(name)).sort()).toEqual([])
  })
})
