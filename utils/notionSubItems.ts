/**
 * @module utils/notionSubItems
 * @description Notion sub-items as sub tasks (#949): the pure parts. Notion's sub-items are a pair of relation
 * properties of a database on itself (a "dual" relation: "Sub-item" lists a page's sub-items in order, "Parent item"
 * the page it belongs to). This module finds that pair in a schema and splits a fetched list into tasks and rows by
 * the issue's rule D2: only a sub-item whose parent is a task in kan-do becomes a row of it, so a sub-item of a
 * sub-item, or one whose parent is outside the board's filter, stays a task of its own (except a parent kan-do holds
 * off the board, such as an archived one: `NotionIntegration.subItemsOfHeldParents`, #1073). Nothing here calls Notion.
 */
import type { NotionDatabaseSchema, NotionPropertyMapping, NotionPropertyType } from '~/types/notion'

/** The sub-item relation and its other side (the parent relation, `null` when Notion does not name it). */
export interface SubItemRelation {
  subItems: string
  parent: string | null
}

/** Where a Notion connection stands on sub-items (`NotionPropertyMapping.subtasks`, D4). */
export type SubItemChoice =
  | { kind: 'open' }
  | { kind: 'no' }
  | { kind: 'yes'; relation: string }

/** The choice a mapping holds: absent = open, `null` = "Kein Feld", a non-empty name = yes. Anything else reads as open. */
export function subItemChoice(mapping: Pick<NotionPropertyMapping, 'subtasks'> | null | undefined): SubItemChoice {
  const value = mapping?.subtasks
  if (value === null) return { kind: 'no' }
  if (typeof value === 'string' && value.trim() !== '') return { kind: 'yes', relation: value }
  return { kind: 'open' }
}

interface RelationDefinition {
  data_source_id?: string
  database_id?: string
  type?: string
  dual_property?: { synced_property_name?: string }
}

function relationOf(property: NotionPropertyType | undefined): RelationDefinition | null {
  if (!property || property.type !== 'relation') return null
  const relation = (property as unknown as { relation?: unknown }).relation
  return typeof relation === 'object' && relation !== null ? (relation as RelationDefinition) : null
}

const normalizeId = (id: string | undefined | null): string => (id ?? '').replace(/-/g, '').toLowerCase()

/** Whether a relation points at the database (or data source) it belongs to, and is dual (it has a parent side). */
function isSelfRelation(relation: RelationDefinition, own: { dataSourceId?: string | null; databaseId?: string | null }): boolean {
  if (relation.type !== 'dual_property') return false
  const targets = [relation.data_source_id, relation.database_id].map(normalizeId).filter((id) => id !== '')
  const owners = [own.dataSourceId, own.databaseId].map(normalizeId).filter((id) => id !== '')
  return targets.some((id) => owners.includes(id))
}

const SUB_ITEM_NAME = /sub|unter|kind|child/i
const PARENT_NAME = /parent|übergeordnet|uebergeordnet|eltern/i
/** Notion's dependencies ("Blocked by" / "Blocking", "Blockiert durch" / "Blockiert") are a dual self relation too, but no sub-items (#990 review). */
const DEPENDENCY_NAME = /block|depend|abhängig|abhaengig|vorgänger|vorgaenger|nachfolger|predecessor|successor/i

/**
 * The names of the schema's self relations that can be the sub-item side, sub-item-like names first (the "Teilaufgaben"
 * field's options). A pair whose other side has a parent-like name offers only its sub-item side.
 */
export function subItemRelationNames(schema: NotionDatabaseSchema | null | undefined, own: { dataSourceId?: string | null; databaseId?: string | null }): string[] {
  const names: string[] = []
  for (const [name, property] of Object.entries(schema ?? {})) {
    const relation = relationOf(property)
    if (!relation || !isSelfRelation(relation, own)) continue
    if (PARENT_NAME.test(name) && !SUB_ITEM_NAME.test(name)) continue
    if (DEPENDENCY_NAME.test(name)) continue
    names.push(name)
  }
  return names.sort((a, b) => Number(SUB_ITEM_NAME.test(b)) - Number(SUB_ITEM_NAME.test(a)))
}

/** The relation `name` and its parent side, when `name` is a self relation of the schema; `null` otherwise. */
export function subItemRelationFor(schema: NotionDatabaseSchema | null | undefined, name: string, own: { dataSourceId?: string | null; databaseId?: string | null }): SubItemRelation | null {
  const relation = relationOf(schema?.[name])
  if (!relation || !isSelfRelation(relation, own)) return null
  const parent = relation.dual_property?.synced_property_name
  return { subItems: name, parent: typeof parent === 'string' && parent !== '' && parent !== name ? parent : null }
}

/**
 * The schema's sub-item relation as Notion's sub-item feature names it ("Sub-item", "Unterelement", …): the first of
 * `subItemRelationNames` with a sub-item-like name, `null` when none has one. What the board asks about and the setup
 * preselects (D3). A self relation with a name of its own is only offered in the settings field, where the user picks
 * it; a guess would take the wrong relation's pages off the board (#990 review).
 */
export function findSubItemRelation(schema: NotionDatabaseSchema | null | undefined, own: { dataSourceId?: string | null; databaseId?: string | null }): SubItemRelation | null {
  const first = subItemRelationNames(schema, own).find((name) => SUB_ITEM_NAME.test(name))
  return first === undefined ? null : subItemRelationFor(schema, first, own)
}

/** The page ids a relation property value holds, in its order (Notion's page object, `{ relation: [{ id }] }`). */
export function relationIds(value: unknown): string[] {
  const list = (value as { relation?: unknown } | null | undefined)?.relation
  if (!Array.isArray(list)) return []
  const ids: string[] = []
  for (const entry of list) {
    const id = (entry as { id?: unknown } | null)?.id
    if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** How a fetched list splits (D2). */
export interface SubItemSplit {
  /** For each task that has sub-items (a parent), its sub-item page ids in the relation's order. */
  rowsOf: Map<string, string[]>
  /** The board pages that are rows of a parent (they leave the list once sub-items are sub tasks). */
  rowPages: Set<string>
}

/**
 * Splits the board's pages by D2. `boardPages` maps each page id the board's fetch returned to its sub-item ids (in
 * the relation's order). A page another board page lists as its sub-item is that page's sub-item; a board page no
 * board page lists is a top task, and only a top task is a parent: its sub-items (board pages or not) are its rows.
 * A sub-item of a sub-item is no row (it stays a task of its own), and so is a page whose parent is not a board page.
 */
export function splitSubItems(boardPages: ReadonlyMap<string, readonly string[]>): SubItemSplit {
  const listedBy = new Map<string, string>()
  for (const [pageId, children] of boardPages) {
    for (const child of children) if (child !== pageId && !listedBy.has(child)) listedBy.set(child, pageId)
  }
  const rowsOf = new Map<string, string[]>()
  const rowPages = new Set<string>()
  for (const [pageId, children] of boardPages) {
    if (listedBy.has(pageId)) continue
    const rows = children.filter((child) => child !== pageId)
    if (rows.length === 0) continue
    rowsOf.set(pageId, rows)
    for (const row of rows) if (boardPages.has(row)) rowPages.add(row)
  }
  return { rowsOf, rowPages }
}
