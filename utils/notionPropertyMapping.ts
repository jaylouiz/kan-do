/**
 * @module utils/notionPropertyMapping
 * @description Pure helpers on `NotionPropertyMapping` (#1021). Nothing here calls Notion.
 */
import type { NotionPropertyMapping } from '~/types/notion'
import { subItemChoice } from '~/utils/notionSubItems'

/** An unset field reads the same as `null` and the empty string. */
const normalize = (value: unknown): unknown => {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, inner]) => [key, normalize(inner)] as const)
      .filter(([, inner]) => inner !== null)
      .sort(([a], [b]) => a.localeCompare(b))
    return entries.length ? Object.fromEntries(entries) : null
  }
  return value
}

/**
 * True when the "Eigenschaften" mapping differs from the saved one in any field. The additional properties
 * (`customProperties`) have their own tab and save, so they are not compared; an unset field equals `null`, except
 * the sub tasks field (#949): there absent means "not answered yet" and `null` "Kein Feld", so it compares by
 * `subItemChoice` (#990 review: "Kein Feld" could not be saved from an open choice).
 */
export const propertyMappingDiffers = (
  edited: NotionPropertyMapping | null | undefined,
  saved: NotionPropertyMapping | null | undefined,
): boolean => {
  if (!edited) return false
  const strip = (mapping: NotionPropertyMapping | null | undefined) => {
    const { customProperties: _customProperties, subtasks: _subtasks, ...rest } = mapping ?? ({} as NotionPropertyMapping)
    return [normalize(rest), subItemChoice(mapping)]
  }
  return JSON.stringify(strip(edited)) !== JSON.stringify(strip(saved))
}
