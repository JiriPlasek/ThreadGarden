<script lang="ts" module>
  /** How every button of the bottom bar looks. */
  export const barButton =
    'hover:bg-accent focus-visible:ring-ring/50 flex h-6 shrink-0 items-center rounded px-1.5 outline-none focus-visible:ring-2';
</script>

<script lang="ts">
  import {
    figuresOf,
    loadWords,
    toneBar,
    usageTone,
    type LoadFigure as Figure,
  } from '#lib/format/machine-usage.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';
  import BarMachine from './BarMachine.svelte';
  import BarTip from './BarTip.svelte';
  import LoadFigure from './LoadFigure.svelte';
  import MachineCard from './MachineCard.svelte';

  /**
   * One machine on the bottom bar: its icon (its name where icons are
   * disabled) and the chosen figures, as icons with percentages or as little
   * bars. Beside little bars a high figure is written out too, for as long as
   * `MachineStatsState.high` says. `folded`: it is in "+N"; the chip stays in
   * the page unseen, so the bar can measure it.
   */
  let { machine, folded }: { machine: MachineEntry; folded: boolean } = $props();

  const { bottomBar, interaction, machineStats } = useApp();

  const stats = $derived(machineStats.reading(machine.id));
  const setup = $derived(bottomBar.setup);
  const figures = $derived(stats ? figuresOf(stats, setup.figures) : []);
  const high = $derived(
    machineStats.high(machine.id).filter((f: Figure) => setup.figures.includes(f)),
  );
  const name = $derived(machineLabel(machine));
</script>

{#if stats}
  <BarTip gone={folded}>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class={barButton}
        aria-label="{name}: {loadWords(stats, setup.figures)}"
        data-bar-machine={machine.id}
        data-hot={high.length > 0 || undefined}
        data-folded={folded || undefined}
        onclick={() => interaction.openMachine(machine.id)}
      >
        <BarMachine machineId={machine.id} />
        {#if setup.look === 'figures'}
          {#each figures as f (f.figure)}
            <span class="pl-1.5"><LoadFigure {...f} /></span>
          {/each}
        {:else}
          <span class="grid gap-0.5 pl-1.5" aria-hidden="true">
            {#each figures as { figure, percent } (figure)}
              <span
                class="bg-foreground/10 block h-1 w-8 overflow-hidden rounded-full dark:bg-foreground/15"
              >
                <span
                  class={cn('block h-full rounded-full', toneBar(usageTone(percent ?? 0)))}
                  style:width="{percent ?? 0}%"
                  data-bar-figure={figure}
                ></span>
              </span>
            {/each}
          </span>
          {#each figures.filter((f) => high.includes(f.figure)) as f (f.figure)}
            <!-- Its room is part of it: the bar measures a high figure by itself. -->
            <span class="pl-1.5" data-high><LoadFigure {...f} /></span>
          {/each}
        {/if}
      </button>
    {/snippet}
    <MachineCard {machine} {stats} />
  </BarTip>
{/if}
