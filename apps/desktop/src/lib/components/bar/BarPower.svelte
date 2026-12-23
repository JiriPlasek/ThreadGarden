<script lang="ts">
  import PlugZapIcon from '@lucide/svelte/icons/plug-zap';
  import { halfMinutes } from '#lib/bar/clock.svelte.js';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { idleShutdownAt, powerText } from '#lib/format/power.js';
  import { spanText } from '#lib/format/usage.js';
  import { wattsText } from '#lib/power-setup.js';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel } from '#lib/state/machines.svelte.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';

  /**
   * What the machines on switchable plugs draw together, and when the first of
   * them shuts itself down for being idle; a line for each on hover. It asks
   * nothing beyond what `PowerState` asks anyway. Gone while no plug has said
   * what it measures.
   */
  const { interaction, machines, power } = useApp();

  const plugs = $derived(
    machines.list.flatMap((machine) => {
      const reading = power.reading(machine.id);
      if (!reading) return [];
      const shown = machines.shown(machine);
      return [
        {
          machine,
          watts: reading.watts,
          shown,
          // A machine that is off shuts nothing down.
          status: shown === 'on' ? power.machine(machine.id) : null,
        },
      ];
    }),
  );
  const metered = $derived(plugs.filter((p) => p.watts !== null));
  const watts = $derived(`${Math.round(metered.reduce((sum, p) => sum + p.watts!, 0))} W`);
  /** The first to shut down. */
  const next = $derived.by(() => {
    let found: { machine: (typeof plugs)[number]['machine']; at: number } | null = null;
    for (const { machine, status } of plugs) {
      const at = idleShutdownAt(status);
      if (at !== null && (!found || at < found.at)) found = { machine, at };
    }
    return found;
  });
  const clock = halfMinutes(() => next !== null);
  const left = $derived(next ? spanText(Math.max(0, next.at - clock.now)) : '');
  const name = $derived(
    `Power: ${watts}` + (next ? `, ${machineLabel(next.machine)} shuts down in ${left}` : ''),
  );
</script>

{#if metered.length > 0}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1 tabular-nums"
        aria-label={name}
        onclick={() => interaction.openMachine((next ?? metered[0]!).machine.id)}
      >
        <PlugZapIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span
          >{watts}{#if next}<span class="text-muted-foreground" data-words
              >{` · off in ${left}`}</span
            >{/if}</span
        >
      </button>
    {/snippet}
    <table class="tabular-nums">
      <thead class="sr-only">
        <tr>
          <th scope="col">Machine</th><th scope="col">Power</th><th scope="col">State</th>
        </tr>
      </thead>
      <tbody>
        {#each plugs as { machine, watts, shown, status } (machine.id)}
          <tr>
            <th scope="row" class="flex items-center gap-1.5 pr-4 text-left font-normal">
              <MachineIcon decorative machineId={machine.id} />
              {machineLabel(machine)}
            </th>
            <td class="pr-4 text-right">{wattsText(watts)}</td>
            <td class="text-muted-foreground">
              {powerText(status, clock.now) ??
                machineState({ name: machine.name, status: shown }).label}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </BarTip>
{/if}
