<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import { windowStatus } from '#lib/state/usage.svelte.js';
  import {
    chipFigure,
    chipTone,
    idleChipKeys,
    usageChips,
    waitsForReset,
  } from '#lib/usage/chips.js';
  import { cn } from '#lib/utils.js';
  import ProviderIcon from './ProviderIcon.svelte';

  /**
   * The bottom bar's limits: one chip per claude.ai account (usage-per-account
   * design §4): its provider's logo (Claude or Codex), then its 5-hour, weekly
   * and per-model figures; amber at a warning, red while the limit refuses. The
   * chip names no account or machine: hovering (and its accessible name) gives
   * the provider, the email, the machines and every window with its reset, and
   * the Usage dialog it opens names them too. No chip for an API key, a provider, or an account
   * with none of those figures. A plan without a 5-hour limit (Ultra) leads
   * with its weekly figure. In short, each chip has its first figure alone.
   * Any chip opens the Usage dialog. The rules are `usage/chips` (the phone's
   * Usage row shares them). With "Nudge me to use unused agents" on, the chip of
   * an account with usage left and no chat working or waiting is tinted and
   * gives a little shake now and then (tinted only, with reduced motion).
   */
  const { usageAccounts, agents, settings, scopes } = useApp();

  const now = $derived(usageAccounts.now);
  const chips = $derived(usageChips(usageAccounts.entries, now));
  const idle = $derived(
    settings.value.nudgeIdleAgents
      ? idleChipKeys(
          usageAccounts.entries,
          agents.items,
          now,
          // Every machine's chats whose message waits for a limit's reset.
          scopes
            .all()
            .flatMap((scope) =>
              scope.scheduled.items
                .filter(waitsForReset)
                .map((s) => ({ machineId: scope.machineId, sessionId: s.sessionId })),
            ),
        )
      : new Set<string>(),
  );
  const IDLE_LINE = 'Ready for work: nothing running on this account';
</script>

{#if chips.length > 0}
  <div class="flex shrink-0 items-center gap-1 whitespace-nowrap">
    {#each chips as chip (chip.key)}
      {@const nudge = idle.has(chip.key)}
      <button
        type="button"
        class={cn(
          'hover:bg-accent focus-visible:ring-ring/50 text-muted-foreground flex h-6 shrink-0 items-center gap-1 rounded px-1.5 tabular-nums outline-none focus-visible:ring-2',
          nudge && 'nudge bg-primary/15 text-foreground ring-primary/50 ring-1',
        )}
        aria-label={nudge ? `${chip.label}; ${IDLE_LINE}` : chip.label}
        title={nudge ? `${chip.title}\n${IDLE_LINE}` : chip.title}
        data-usage-status={windowStatus(chip.windows[0]!, now) ?? 'unknown'}
        data-nudge={nudge ? '' : undefined}
        onclick={() => usageAccounts.open()}
      >
        <ProviderIcon codex={chip.codex} decorative />
        {#each chip.windows as w, i (w.key)}
          <span class={cn(chipTone(w, now))} data-words={i > 0 || undefined}
            >{i > 0 ? ' · ' : ''}{chipFigure(w, now)}</span
          >
        {/each}
        {#if chip.asOf}
          <span class="opacity-70">· as of {chip.asOf}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}

<style>
  /* A short side-to-side shake, then a rest: about one shake every 4 s. */
  .nudge {
    animation: usage-nudge 4s ease-in-out infinite;
  }
  @keyframes usage-nudge {
    0%,
    12%,
    100% {
      transform: translateX(0);
    }
    2%,
    6%,
    10% {
      transform: translateX(-2px);
    }
    4%,
    8% {
      transform: translateX(2px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .nudge {
      animation: none;
    }
  }
</style>
