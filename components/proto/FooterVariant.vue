<!-- PROTOTYPE ONLY (#1055): sets data-footer-v on <html> from ?variant= ; the CSS below restyles the card footer per variant. -->
<template><span hidden /></template>
<script setup lang="ts">
defineOptions({ name: 'ProtoFooterVariant' })
const route = useRoute()
watchEffect(() => {
  if (!import.meta.client) return
  const v = typeof route.query.variant === 'string' ? route.query.variant : 'o'
  document.documentElement.dataset.footerV = v
})
</script>
<style>
/* Footer ink: the icons and the text of the footer (source icon, chip label, badges) */

/* ---------- A: grey tone (the user's idea) ---------- */
html[data-footer-v="a"] .task-footer { --ui-text-muted: var(--ui-color-neutral-400); --ui-text-highlighted: var(--ui-color-neutral-500); --ui-text: var(--ui-color-neutral-500); }
html[data-footer-v="a"] .task-footer .chip:not(.chip--now) {
  --chip-track: color-mix(in oklab, var(--ui-color-neutral-50), var(--ui-color-neutral-100));
  --chip-fill: color-mix(in oklab, var(--ui-color-neutral-100), var(--ui-color-neutral-200));
  color: var(--ui-color-neutral-500);
}
html[data-footer-v="a"] .task-footer [data-slot="base"]:not(.priority-high) { background: color-mix(in oklab, var(--ui-color-neutral-50), var(--ui-color-neutral-100)) !important; color: var(--ui-color-neutral-500) !important; }
html[data-footer-v="a"] .task-footer .priority-high { background-color: var(--ui-color-warning-50) !important; color: var(--ui-color-warning-600) !important; }
html[data-footer-v="a"] .task-footer .carry-over-dot { opacity: .55; }

/* ---------- B: plain text, no fills, hairline above ---------- */
html[data-footer-v="b"] .task-footer { --ui-text-muted: var(--ui-color-neutral-400); --ui-text-highlighted: var(--ui-color-neutral-500); --ui-text: var(--ui-color-neutral-500); }
html[data-footer-v="b"] [data-slot="footer"]:has(.task-footer) { border-top: 1px solid color-mix(in oklab, var(--ui-border), transparent 40%); margin-inline: .75rem; padding-inline: 0; padding-top: .375rem; }
html[data-footer-v="b"] .task-footer .chip:not(.chip--now) { --chip-track: transparent; --chip-fill: color-mix(in oklab, var(--ui-color-neutral-200), transparent 30%); background: transparent; color: var(--ui-color-neutral-500); padding-inline: 0; }
html[data-footer-v="b"] .task-footer .chip:not(.chip--now) .chip__fill { display: none; }
html[data-footer-v="b"] .task-footer [data-slot="base"]:not(.priority-high) { background: transparent !important; color: var(--ui-color-neutral-500) !important; padding-inline: .25rem; }
html[data-footer-v="b"] .task-footer .priority-high { background: transparent !important; color: var(--ui-color-warning-600) !important; padding-inline: .25rem; }
html[data-footer-v="b"] .task-footer .carry-over-dot { opacity: .5; }

/* ---------- C: quiet until needed ---------- */
html[data-footer-v="c"] .task:not([data-current]) .task-footer { opacity: .5; transition: opacity var(--duration-base) var(--ease-standard); }
html[data-footer-v="c"] .task:not([data-current]):is(:hover, :focus-within, [data-sheet-active]) .task-footer { opacity: 1; }
html[data-footer-v="c"] .task:not([data-current]) .task-footer [data-slot="base"],
html[data-footer-v="c"] .task:not([data-current]) .task-footer .chip { zoom: .92; }
</style>
