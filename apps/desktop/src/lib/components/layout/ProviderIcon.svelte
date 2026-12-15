<script lang="ts">
  import { providerMarks } from '#lib/assets/provider-marks.js';
  /** `decorative`: a mark beside text that already names the provider (no label, no hover). */
  let {
    codex,
    decorative = false,
    class: className,
  }: { codex: boolean; decorative?: boolean; class?: string } = $props();
  const label = $derived(codex ? 'Codex (ChatGPT)' : 'Claude');
</script>

<span
  role={decorative ? undefined : 'img'}
  aria-label={decorative ? undefined : label}
  aria-hidden={decorative ? 'true' : undefined}
  title={decorative ? undefined : label}
  data-provider={codex ? 'codex' : 'claude'}
  class={['inline-flex size-3 shrink-0 items-center justify-center', className]}
>
  <svg viewBox="0 0 24 24" class="size-3" fill="currentColor" aria-hidden="true">
    <path d={codex ? providerMarks.openai : providerMarks.claude} />
  </svg>
</span>
