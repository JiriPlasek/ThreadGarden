<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import { windowStatus } from '#lib/state/usage.svelte.js';
  import { chipFigure, chipTone, usageChips } from '#lib/usage/chips.js';
  import { cn } from '#lib/utils.js';
  import ProviderIcon from './ProviderIcon.svelte';

  /**
   * The bottom strip's usage: one chip per claude.ai account (usage-per-account
   * design §4): its provider's logo (Claude or Codex), then its 5-hour, weekly
   * and per-model figures; amber at a warning, red while the limit refuses. The
   * chip names no account or machine: hovering (and its accessible name) gives
   * the provider, the email, the machines and every window with its reset, and
   * the Usage dialog it opens names them too. No chip for an API key, a provider, or an account
   * with none of those figures. A plan without a 5-hour limit (Ultra) leads
   * with its weekly figure. A narrow bar shows each chip's first figure alone.
   * Any chip opens the Usage dialog. The rules are `usage/chips` (the phone's
   * Usage row shares them).
   */
  type Props = {
    /** Only the 5-hour figures; measured from the bar when not given. */
    compact?: boolean;
  };
  const { compact }: Props = $props();
  const { usageAccounts } = useApp();

  /** Below this bar width the chips shrink to their first figure. */
  const NARROW = 960;

  let root = $state<HTMLElement>();
  let narrow = $state(false);
  const isCompact = $derived(compact ?? narrow);

  $effect(() => {
    const bar = root?.parentElement;
    if (!bar || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => (narrow = bar.clientWidth < NARROW));
    observer.observe(bar);
    return () => observer.disconnect();
  });

  const now = $derived(usageAccounts.now);
  const chips = $derived(usageChips(usageAccounts.entries, now));
</script>

{#if chips.length > 0}
  <div bind:this={root} class="flex shrink-0 items-center gap-1 whitespace-nowrap">
    {#each chips as chip (chip.key)}
      {@const shown = isCompact ? chip.windows.slice(0, 1) : chip.windows}
      <button
        type="button"
        class="hover:bg-accent focus-visible:ring-ring/50 text-muted-foreground flex h-6 shrink-0 items-center gap-1 rounded px-1.5 tabular-nums outline-none focus-visible:ring-2"
        aria-label={chip.label}
        title={chip.title}
        data-usage-status={windowStatus(chip.windows[0]!, now) ?? 'unknown'}
        onclick={() => usageAccounts.open()}
      >
        <ProviderIcon codex={chip.codex} decorative />
        {#each shown as w, i (w.key)}
          <span class={cn(chipTone(w, now))}>{i > 0 ? ' · ' : ''}{chipFigure(w, now)}</span>
        {/each}
        {#if chip.asOf}
          <span class="opacity-70">· as of {chip.asOf}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
