<script lang="ts">
  import WifiIcon from '@lucide/svelte/icons/wifi';
  import { untrack } from 'svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import { pingText, pingTone, type Ping } from '#lib/state/machine-pings.svelte.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import BarMachine from './BarMachine.svelte';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';
  import { toned } from './tone';

  /**
   * The slowest paired machine's ping, amber from 150 ms, red from 500 ms or
   * with no answer; every machine's on hover. The machines are timed only
   * while this is on the bar. Gone while no ping is known: no paired machine is
   * on, or each is too old to be asked.
   */
  const { interaction, machines, pings } = useApp();

  $effect(() => untrack(() => pings.watch()));

  const on = $derived(machines.list.filter((m) => !m.local && machines.shown(m) === 'on'));
  const time = (p: Ping): number => (p === 'none' ? Infinity : p);
  const slowest = $derived.by(() => {
    let found: { machine: MachineEntry; ping: Ping } | null = null;
    for (const machine of on) {
      const ping = pings.of(machine.id);
      if (ping !== null && (!found || time(ping) > time(found.ping))) found = { machine, ping };
    }
    return found;
  });
  const name = $derived.by(() => {
    if (!slowest) return '';
    const machine = machineLabel(slowest.machine);
    if (slowest.ping === 'none') return `Connection: ${machine} gives no answer`;
    return `Connection: ${machine}${on.length > 1 ? ' is the slowest' : ''}, ${pingText(slowest.ping)}`;
  });
</script>

{#if slowest}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1"
        aria-label={name}
        onclick={() => interaction.openMachine(slowest.machine.id)}
      >
        <WifiIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <BarMachine machineId={slowest.machine.id} />
        <!-- Room for "999 ms": a ping changes four times a minute. -->
        <span {...toned(pingTone(slowest.ping), 'min-w-[6ch] text-left tabular-nums')}
          >{pingText(slowest.ping)}</span
        >
      </button>
    {/snippet}
    <table class="tabular-nums">
      <thead class="sr-only">
        <tr><th scope="col">Machine</th><th scope="col">Ping</th></tr>
      </thead>
      <tbody>
        {#each on as machine (machine.id)}
          {@const ping = pings.of(machine.id)}
          <tr>
            <th scope="row" class="flex items-center gap-1.5 pr-4 text-left font-normal">
              <MachineIcon decorative machineId={machine.id} />
              {machineLabel(machine)}
            </th>
            <td class="text-right">
              {#if ping === null}
                <span class="text-muted-foreground">—</span>
              {:else}
                <span {...toned(pingTone(ping))}>{pingText(ping)}</span>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </BarTip>
{/if}
