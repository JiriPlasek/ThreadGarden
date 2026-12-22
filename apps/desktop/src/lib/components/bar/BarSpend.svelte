<script lang="ts">
  import CoinsIcon from '@lucide/svelte/icons/coins';
  import { untrack } from 'svelte';
  import { weekdayOf } from '#lib/components/analytics/format.js';
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import { dollars, spendText } from '#lib/state/spend.svelte.js';
  import { cn } from '#lib/utils.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';

  /**
   * What today's work cost, over every machine that is on, and the last seven
   * days as columns; each day, and who isn't counted, on hover. A click opens
   * Analytics. The machines are asked only while this is on the bar. Gone
   * until one has answered.
   */
  const { machines, spend, tabs } = useApp();

  $effect(() => untrack(() => spend.watch()));

  const days = $derived(spend.days);
  const today = $derived(spendText(days?.at(-1)?.cost ?? 0));
  const dearest = $derived(Math.max(...(days ?? []).map((d) => d.cost), 0));
</script>

{#if days}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1 tabular-nums"
        aria-label="Spend today: {today}"
        onclick={tabs.showAnalytics}
      >
        <CoinsIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span>{today}</span>
        <span class="ml-0.5 h-3.5" data-words aria-hidden="true">
          <span class="flex h-full items-end gap-0.5">
            {#each days as { day, cost }, i (day)}
              <span
                class={cn(
                  'min-h-px w-1 rounded-t-[1.5px]',
                  i === days.length - 1
                    ? 'bg-[#2a78d6] dark:bg-[#3987e5]'
                    : 'bg-muted-foreground/40',
                )}
                style:height={cost > 0 ? `${Math.round((cost / dearest) * 100)}%` : undefined}
                data-spend-day={day}
              ></span>
            {/each}
          </span>
        </span>
      </button>
    {/snippet}
    <table class="tabular-nums">
      <thead class="sr-only">
        <tr><th scope="col">Day</th><th scope="col">Cost</th></tr>
      </thead>
      <tbody>
        {#each days as { day, cost }, i (day)}
          {@const weight = i === days.length - 1 ? 'font-medium' : 'font-normal'}
          <tr>
            <th scope="row" class={cn('pr-6 text-left', weight)}
              >{i === days.length - 1 ? 'Today' : weekdayOf(day)}</th
            >
            <td class={cn('text-right', weight)}>{dollars(cost)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
    {#if spend.missing.length > 0}
      <p class="mt-1">
        Not counted: {spend.missing.map((id) => machineNameOf(machines, id)).join(', ')}
      </p>
    {/if}
    <p class="text-muted-foreground mt-1">
      Estimated at API list prices; your plan costs what it costs.
    </p>
  </BarTip>
{/if}
