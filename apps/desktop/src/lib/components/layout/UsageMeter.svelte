<script lang="ts">
  import type { UsageWindow } from '@threadgarden/protocol';
  import { clockTime, percentText, resetText } from '#lib/format/usage.js';
  import { useApp } from '#lib/state/context.js';
  import { windowLabel, windowStatus } from '#lib/state/usage.svelte.js';
  import { chipWindows } from '#lib/usage/accounts.js';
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
   * Any chip opens the Usage dialog.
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
  const hasReset = (w: UsageWindow): boolean => w.resetsAt !== undefined && w.resetsAt <= now;

  const SHORT: Record<string, string> = {
    five_hour: '5h',
    current: '5h',
    seven_day: 'Week',
    seven_day_opus: 'Opus',
    seven_day_sonnet: 'Sonnet',
  };
  const shortLabel = (w: UsageWindow): string =>
    SHORT[w.key] ?? (w.key.startsWith('model:') ? (w.label ?? w.key.slice(6)) : w.key);

  const isFiveHour = (w: UsageWindow): boolean => w.key === 'five_hour' || w.key === 'current';

  /** One figure of a chip: "5h 42%", or just the label once its window has reset. */
  const figure = (w: UsageWindow): string => {
    const label = shortLabel(w);
    if (windowStatus(w, now) === 'rejected' && isFiveHour(w)) return `${label} Limit reached`;
    if (hasReset(w) || w.utilization === undefined) return label;
    return `${label} ${percentText(w.utilization)}`;
  };

  const tone = (w: UsageWindow): string => {
    const status = windowStatus(w, now);
    return status === 'rejected'
      ? 'text-danger-700 dark:text-danger-400'
      : status === 'allowed_warning'
        ? 'text-needs-you-700 dark:text-needs-you-400'
        : '';
  };

  const line = (w: UsageWindow): string => {
    const parts = [windowLabel(w)];
    if (hasReset(w)) return `${parts[0]}: ${resetText(w.resetsAt!, now)}`;
    const detail: string[] = [];
    if (w.utilization !== undefined) detail.push(percentText(w.utilization));
    if (w.resetsAt !== undefined) detail.push(resetText(w.resetsAt, now));
    return detail.length > 0 ? `${parts[0]}: ${detail.join(', ')}` : parts[0]!;
  };

  type Chip = {
    key: string;
    windows: UsageWindow[];
    codex: boolean;
    asOf: string | undefined;
    title: string;
    label: string;
  };

  /** The chips: an entry shows when it is a login with any figure a chip shows. */
  const chips = $derived.by((): Chip[] => {
    const out: Chip[] = [];
    for (const e of usageAccounts.entries) {
      if (e.account && e.account.kind !== 'login') continue;
      const windows = chipWindows(e);
      if (windows.length === 0) continue;
      const asOf = e.asOf === undefined ? undefined : clockTime(e.asOf);
      const names = e.machines.map((m) => m.name).join(', ');
      const codex = e.account?.runtime === 'codex';
      const lines = [
        `${codex ? 'Codex' : 'Claude'} · ${e.account?.email ?? 'Account not known yet'}`,
        `Machines: ${names}`,
        ...e.windows.map(line),
        ...(asOf ? [`As of ${asOf}`] : []),
      ];
      out.push({
        key: e.key,
        windows,
        codex,
        asOf,
        title: lines.join('\n'),
        label: `Usage: ${lines.join('; ')}`,
      });
    }
    return out;
  });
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
          <span class={cn(tone(w))}>{i > 0 ? ' · ' : ''}{figure(w)}</span>
        {/each}
        {#if chip.asOf}
          <span class="opacity-70">· as of {chip.asOf}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
