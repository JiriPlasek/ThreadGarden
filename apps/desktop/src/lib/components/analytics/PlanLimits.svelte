<script lang="ts">
  import { onMount } from 'svelte';
  import { agoText, atTimeText, percentText, spanText } from '#lib/format/usage.js';
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import { hasReset, listedWindows, windowLabel } from '#lib/state/usage.svelte.js';
  import { groupUsage } from '#lib/usage/accounts.js';
  import ProviderIcon from '../layout/ProviderIcon.svelte';
  import { limitForecast } from './insights';

  let { machineIds }: { machineIds: readonly string[] } = $props();
  const { scopes, machines, usageAccounts } = useApp();
  let now = $state(Date.now());
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  // Group only the contributing machines. In particular a newer reading
  // from a disconnected copy of the account must not replace a live one.
  const accounts = $derived.by(() => {
    const selected = scopes
      .all()
      .filter((s) => machineIds.includes(s.machineId) && s.usage.connected);
    return groupUsage(
      selected.map(({ machineId, usage }) => ({
        machineId,
        name: machineNameOf(machines, machineId),
        state: usage.value,
        connected: true,
      })),
    ).flatMap((entry) => {
      if (entry.account && entry.account.kind !== 'login') return [];
      const windows = listedWindows(entry.windows).filter(
        (w) =>
          w.key !== 'extra_usage' &&
          !hasReset(w, now) &&
          (w.utilization !== undefined || w.status === 'rejected'),
      );
      if (!windows.length) return [];
      return [{ ...entry, windows }];
    });
  });
</script>

{#if accounts.length}
  <section class="bg-background rounded-lg border p-4" aria-label="Current plan limits">
    <div class="flex items-start gap-3">
      <div class="min-w-0 flex-1">
        <h3 class="text-sm font-medium">Current plan limits</h3>
        <p class="text-muted-foreground text-xs">
          Account-wide. Forecasts assume the same average pace since the window began.
        </p>
      </div>
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground shrink-0 text-xs hover:underline"
        onclick={usageAccounts.open}>View usage</button
      >
    </div>
    <div class="mt-3 grid gap-3 lg:grid-cols-2">
      {#each accounts as entry (entry.key)}
        {@const codex = entry.account?.runtime === 'codex'}
        {@const names = entry.machines.map((m) => m.name).join(', ')}
        <div class="bg-muted/30 min-w-0 space-y-3 rounded-md border p-3 text-xs">
          <div class="flex items-center gap-1.5 font-medium">
            <ProviderIcon {codex} decorative />
            <span>{codex ? 'Codex' : 'Claude'}</span>
            <span class="text-muted-foreground min-w-0 truncate font-normal" title={names}
              >{entry.account?.email || names}</span
            >
          </div>
          {#each entry.windows as w (w.key)}
            {@const forecast = limitForecast(w, now)}
            {@const exhausted = (w.utilization ?? 0) >= 100}
            {@const limited = w.status === 'rejected' || exhausted}
            {@const remaining = Math.max(0, Math.min(100, 100 - (w.utilization ?? 100)))}
            <div class="space-y-1">
              <div class="flex flex-wrap justify-between gap-1">
                <span>{windowLabel(w)}</span>
                <span class="font-medium tabular-nums"
                  >{exhausted
                    ? 'Limit reached'
                    : limited
                      ? 'Usage blocked'
                      : percentText(remaining) + ' left'}</span
                >
              </div>
              {#if w.utilization !== undefined}
                <div class="bg-muted h-1.5 overflow-hidden rounded-full" aria-hidden="true">
                  <div
                    class="h-full rounded-full {limited || typeof forecast === 'number'
                      ? 'bg-amber-500'
                      : 'bg-[var(--viz-s1)]'}"
                    style:width={remaining + '%'}
                  ></div>
                </div>
              {/if}
              <div
                class="text-muted-foreground flex flex-wrap justify-between gap-x-2 gap-y-0.5 text-[0.6875rem]"
              >
                <span
                  >{w.resetsAt ? 'Resets ' + atTimeText(w.resetsAt, now) + ' · ' : ''}Seen {agoText(
                    w.observedAt,
                    now,
                  )}</span
                >
                {#if typeof forecast === 'number'}
                  <span class="font-medium text-amber-800 dark:text-amber-300"
                    >May run out in {spanText(forecast - now)}</span
                  >
                {:else if forecast === 'within'}
                  <span>On pace to last until reset</span>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/each}
    </div>
  </section>
{/if}
