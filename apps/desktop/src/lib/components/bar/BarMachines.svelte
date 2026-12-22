<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import {
    figurePercent,
    figuresOf,
    FIGURE_LABELS,
    LOAD_FIGURES,
    loadWords,
    toneText,
    usageTone,
    type LoadFigure as Figure,
  } from '#lib/format/machine-usage.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';
  import BarMachine from './BarMachine.svelte';
  import BarTip from './BarTip.svelte';
  import LoadFigure from './LoadFigure.svelte';
  import MachineChip, { barButton } from './MachineChip.svelte';

  /**
   * The bottom bar's machines (bottom bar design, "Machines"): a chip for each
   * that is on and says how loaded it is. The first `shown` have one of their
   * own, the others are counted in "+N", which names the worst of their high
   * figures: folding never hides trouble.
   */
  let { shown }: { shown: number } = $props();

  const { bottomBar, interaction, machines, machineStats } = useApp();

  const on = $derived(
    machines.list.filter((m) => machines.shown(m) === 'on' && machineStats.reading(m.id) !== null),
  );
  const folded = $derived(on.slice(shown));

  type Worst = { machine: MachineEntry; figure: Figure; percent: number };
  /** The highest of the folded machines' high figures; null: all is well there. */
  const worst = $derived.by((): Worst | null => {
    let found: Worst | null = null;
    for (const machine of folded) {
      const stats = machineStats.reading(machine.id);
      if (!stats) continue;
      for (const figure of machineStats.high(machine.id)) {
        if (!bottomBar.setup.figures.includes(figure)) continue;
        const percent = figurePercent(stats, figure) ?? 0;
        if (!found || percent > found.percent) found = { machine, figure, percent };
      }
    }
    return found;
  });
  const name = $derived(
    `${folded.length} more ${folded.length === 1 ? 'machine' : 'machines'}` +
      (worst
        ? `. ${machineLabel(worst.machine)}: ${FIGURE_LABELS[worst.figure]} ${worst.percent}%`
        : ''),
  );
</script>

{#each on as machine, i (machine.id)}
  <MachineChip {machine} folded={i >= shown} />
{/each}
{#if folded.length > 0}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class={cn(barButton, 'text-muted-foreground')}
        aria-label={name}
        data-bar-plus
        onclick={() => interaction.openMachine((worst?.machine ?? folded[0]!).id)}
      >
        +{folded.length}{#if worst}{@render figure(
            worst.machine.id,
            worst.figure,
            worst.percent,
          )}{/if}
      </button>
    {/snippet}
    <table class="tabular-nums">
      <thead class="sr-only">
        <tr>
          <th scope="col">Machine</th>
          {#each LOAD_FIGURES as f (f)}<th scope="col">{FIGURE_LABELS[f]}</th>{/each}
        </tr>
      </thead>
      <tbody>
        {#each folded as machine (machine.id)}
          {@const stats = machineStats.reading(machine.id)}
          {#if stats}
            <tr>
              <th scope="row" class="flex items-center gap-1.5 pr-4 text-left font-normal">
                <MachineIcon decorative machineId={machine.id} />
                {machineLabel(machine)}
              </th>
              {#each LOAD_FIGURES as f (f)}
                {@const percent = figurePercent(stats, f)}
                <td class="pr-3 last:pr-0">
                  {#if percent !== null || f !== 'disk'}<LoadFigure figure={f} {percent} />{/if}
                </td>
              {/each}
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </BarTip>
{/if}

{#snippet figure(machineId: string, f: Figure, percent: number)}
  <span class="flex items-center gap-1 pl-1.5">
    <BarMachine {machineId} />
    <LoadFigure figure={f} {percent} />
  </span>
{/snippet}

<!-- Samples for the bar to measure what isn't on show: "+N", its figure, and a high one beside little bars. -->
{#if on.length > 0}
  <div class="invisible absolute top-0 left-0 flex h-0 overflow-hidden" aria-hidden="true">
    <span class={barButton} data-probe="plus">+{on.length}</span>
    <span class="flex items-center gap-1 pl-1.5" data-probe="plusHigh">
      <!-- Whichever machine it names. Icons are all as wide; names lie over each other here. -->
      <span class="grid">
        {#each machines.iconsDisabled ? on : on.slice(0, 1) as machine (machine.id)}
          <span class="[grid-area:1/1]"><BarMachine machineId={machine.id} /></span>
        {/each}
      </span>
      <LoadFigure figure="cpu" percent={100} />
    </span>
    {#if bottomBar.setup.look === 'bars'}
      <span class="pl-1.5" data-probe="high"><LoadFigure figure="cpu" percent={100} /></span>
    {/if}
  </div>
{/if}
