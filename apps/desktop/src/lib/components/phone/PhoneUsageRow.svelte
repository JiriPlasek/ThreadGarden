<script lang="ts">
  import GaugeIcon from '@lucide/svelte/icons/gauge';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import { windowStatus } from '#lib/state/usage.svelte.js';
  import { chipFigure, chipTone, usageChips } from '#lib/usage/chips.js';
  import { cn } from '#lib/utils.js';

  /**
   * The phone menu's Usage row (phone usage row design), where the desktop's
   * Analytics row sits: "Usage", then each account's provider logo and first
   * figure, as the bottom strip's chips show them on a narrow bar (the same
   * rules, `usage/chips`). More than two accounts show the first two and
   * "+N". An account whose machines are all off shows its last figure dimmed.
   * No figure when no account has one. Opens the Usage dialog.
   */
  type Props = {
    /** The menu row's look (the places column's `itemClass`). */
    class?: string;
    /** The row was chosen (the phone then leaves its menu). */
    onSelect?: () => void;
  };
  const { class: className, onSelect }: Props = $props();
  const { usageAccounts } = useApp();

  /** Accounts shown in full before "+N". */
  const SHOWN = 2;

  const now = $derived(usageAccounts.now);
  const figures = $derived(
    usageChips(usageAccounts.entries, now).map((chip) => {
      const w = chip.windows[0]!;
      const figure = chipFigure(w, now);
      const provider = chip.codex ? 'Codex' : 'Claude';
      return {
        key: chip.key,
        codex: chip.codex,
        figure,
        tone: chipTone(w, now),
        status: windowStatus(w, now) ?? 'unknown',
        asOf: chip.asOf,
        spoken: `${provider} ${figure}${chip.asOf ? ` as of ${chip.asOf}` : ''}`,
      };
    }),
  );
  const shown = $derived(figures.slice(0, SHOWN));
  const more = $derived(figures.length - shown.length);
  const label = $derived(
    figures.length > 0 ? `Usage: ${figures.map((f) => f.spoken).join(', ')}` : 'Usage',
  );

  const choose = (): void => {
    usageAccounts.open();
    onSelect?.();
  };
</script>

<button
  type="button"
  class={className}
  aria-label={label}
  title={figures.length > 0 ? label : undefined}
  onclick={choose}
>
  <GaugeIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
  <span class="shrink-0">Usage</span>
  {#if figures.length > 0}
    <span
      class="text-muted-foreground ml-auto flex min-w-0 items-center gap-2 overflow-hidden text-xs whitespace-nowrap tabular-nums"
    >
      {#each shown as f (f.key)}
        <span
          class={cn('flex min-w-0 items-center gap-1', f.asOf && 'opacity-70')}
          data-usage-status={f.status}
        >
          <ProviderIcon codex={f.codex} decorative />
          <span class={cn('truncate', f.tone)}>{f.figure}</span>
        </span>
      {/each}
      {#if more > 0}
        <span class="shrink-0">+{more}</span>
      {/if}
    </span>
  {/if}
</button>
