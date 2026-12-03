/**
 * Drift check for the hand-written Notion stub responses (#982): the stub may answer with less than Notion does, but
 * never with a key Notion does not send. `keyPaths` lists the key paths of a value (array items as `[]`, values
 * themselves ignored); `missingFrom` names the paths of a stub value that no real sample has.
 */
export const keyPaths = (value: unknown, prefix = ''): Set<string> => {
  const paths = new Set<string>()
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, `${path}[]`)
    } else if (typeof node === 'object' && node !== null) {
      for (const [key, child] of Object.entries(node)) {
        const next = path ? `${path}.${key}` : key
        paths.add(next)
        walk(child, next)
      }
    }
  }
  walk(value, prefix)
  return paths
}

/** The paths of `stub` that none of the `real` samples contains, sorted. */
export const missingFrom = (stub: unknown, real: unknown[], prefix = ''): string[] => {
  const known = new Set(real.flatMap((sample) => [...keyPaths(sample, prefix)]))
  return [...keyPaths(stub, prefix)].filter((path) => !known.has(path)).sort()
}

/**
 * `missingFrom`, split (#995): a missing path below an array that every real sample has but always empty (`[]`) is
 * `uncovered` (the real data cannot say whether Notion sends it), every other missing path is `invented`.
 */
export const splitMissing = (stub: unknown, real: unknown[], prefix = ''): { uncovered: string[]; invented: string[] } => {
  const known = new Set(real.flatMap((sample) => [...keyPaths(sample, prefix)]))
  const uncovered: string[] = []
  const invented: string[] = []
  for (const path of missingFrom(stub, real, prefix)) {
    const items = path.indexOf('[]')
    const array = items > 0 ? path.slice(0, items) : null
    const emptyOnly = array !== null && known.has(array) && ![...known].some((p) => p.startsWith(`${array}[]`))
    ;(emptyOnly ? uncovered : invented).push(path)
  }
  return { uncovered, invented }
}

/** The Notion property type of a stub property value: its one value key (`select`, `title`, ...), `id` and `type` aside. */
export const stubPropertyType = (value: Record<string, unknown>): string =>
  typeof value.type === 'string' ? value.type : (Object.keys(value).find((key) => key !== 'id' && key !== 'type') ?? '')
