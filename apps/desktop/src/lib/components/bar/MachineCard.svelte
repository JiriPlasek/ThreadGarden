<script lang="ts">
  import type { MachineStats } from '@threadgarden/protocol';
  import {
    FIGURE_LABELS,
    figureDetail,
    figuresOf,
    LOAD_FIGURES,
    osLabel,
    toneText,
    usageTone,
  } from '#lib/format/machine-usage.js';
  import { useApp } from '#lib/state/context.js';
  import { pingText } from '#lib/state/machine-pings.svelte.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * What a machine's chip on the bottom bar tells on hover: its name and
   * system, every figure with what it is of (also those not chosen for the
   * bar), how many agents work there, and its ping when that is known.
   */
  let { machine, stats }: { machine: MachineEntry; stats: MachineStats } = $props();

  const { agents, pings } = useApp();

  const working = $derived(
    agents.items.filter((a) => a.machineId === machine.id && a.status === 'working').length,
  );
  const ping = $derived(pings.of(machine.id));
  const wsl = $derived(machine.info?.host === 'wsl');
</script>

<p>
  <span class="font-medium">{machineLabel(machine)}</span>
  <span class="text-muted-foreground"> · {osLabel(machine.info)}</span>
</p>
<table class="my-1 tabular-nums">
  <tbody>
    {#each figuresOf(stats, LOAD_FIGURES) as { figure, percent } (figure)}
      <tr>
        <th scope="row" class="pr-4 text-left font-normal">{FIGURE_LABELS[figure]}</th>
        <td class={cn('pr-4 text-right', percent !== null && toneText(usageTone(percent)))}>
          {percent === null ? '—' : `${percent}%`}
        </td>
        <td class="text-muted-foreground">{figureDetail(stats, figure, wsl)}</td>
      </tr>
    {/each}
  </tbody>
</table>
<p class="text-muted-foreground">
  {working === 0 ? 'No agents working' : `${working} ${working === 1 ? 'agent' : 'agents'} working`}
  {#if ping !== null}· Ping {pingText(ping)}{/if}
</p>
