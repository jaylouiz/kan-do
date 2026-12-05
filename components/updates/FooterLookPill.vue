<!--
@component FooterLookPill
@kind block
@category feedback
@description Kan-do Next's temporary footer-look switch (#1055): a small floating pill with arrows around the current look, that flips the card footer between plain text (C), grey tone (B) and today's look without a reload
@usage <FooterLookPill /> once in AppShell, Kan-do Next only, through the `__KANDO_NEXT__` gate; deleted by hardening together with the losing look
@avoid Any build but Kan-do Next; not a Pattern, a throwaway test tool. Dev-only copy, no i18n keys.
@responsibility
- Shows the current look and steps back or forward through plain, grey, today (the same cycle as Alt+F and the palette row)
- Fixed bottom left, above the mobile nav on a narrow window; hidden for the feedback screenshot (`kando-capturing` on <html>)
- Its layout lives in `assets/css/footer-look.css` (`.footer-look-pill`), loaded with the looks, so one file goes with the switch
-->
<template>
  <div class="footer-look-pill" role="group" aria-label="Footer-Look" data-testid="footer-look-pill">
    <UButton
      :icon="ICONS.back"
      color="neutral"
      variant="ghost"
      aria-label="Vorheriger Footer-Look"
      @click="cycleFooterLook(-1)"
    />
    <span data-testid="footer-look-label">{{ FOOTER_LOOK_LABELS[footerLook] }}</span>
    <UButton
      :icon="ICONS.forward"
      color="neutral"
      variant="ghost"
      aria-label="Nächster Footer-Look"
      @click="cycleFooterLook(1)"
    />
  </div>
</template>

<script setup lang="ts">
import { FOOTER_LOOK_LABELS, cycleFooterLook, footerLook } from '~/lib/footerLook'
import { ICONS } from '~/lib/icons'

defineOptions({ name: 'FooterLookPill' })
</script>
