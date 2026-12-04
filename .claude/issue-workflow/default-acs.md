# Default acceptance criteria (UI)

Partial of `.claude/issue-workflow.md`, section "Default acceptance criteria (UI)".

Add these to every UI spec unless they do not apply:
- [ ] Empty, loading and error states handled (a new or changed state gets its ARIA snapshot in `tests/e2e/state-structure.spec.ts`)
- [ ] Works at 390px and on desktop (light only, see DESIGN.md)
- [ ] All UI copy via i18n keys, present in `de.json` and `en.json` (`npm run i18n:check`)
- [ ] Keyboard and screen-reader behaviour correct; contrast meets WCAG 2.2 AA
- [ ] Nuxt UI semantic tokens only: no raw hex, palette classes or arbitrary values
- [ ] A time-scoped group or panel handles its stale case (open past the boundary: midnight, day close)
- [ ] A create or push path of a synced source: test a fetch landing before the push (no duplicate, no overwrite)
- [ ] The design review (profile "Design quality", gate) leaves no P0/P1 the PR introduced
- [ ] (only if the UX decision left a look choice open) variants compared with `/impeccable live`, choice noted in the PR
