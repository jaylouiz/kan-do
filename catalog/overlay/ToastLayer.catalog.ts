import type { CatalogEntry } from '../types'

/** Description, usage and avoid come from the doc block of the component (the manifest). */
export default {
  component: 'ToastLayer',
  source: 'app',
  alternatives: ['ResponsiveOverlay', 'AppDialog'],
  sampleNote: 'renders nothing of its own: it is the place inside an open modal where the app\'s one toaster renders (#991), so it has no inline sample. Its hosts are the modal shells (TaskMorphShell, ResponsiveOverlay, AppDialog).',
  states: [],
} satisfies CatalogEntry
