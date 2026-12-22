<script lang="ts">
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import Percent from '#lib/components/bar/Percent.svelte';
  import { toned } from '#lib/components/bar/tone.js';
  import {
    FIGURE_LABELS,
    figurePercent,
    loadWords,
    usageTone,
    type LoadFigure,
  } from '#lib/format/machine-usage.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Machines window's list: every machine in the user's order with its RAM
   * and CPU, or its state while it isn't on. A single-select list: ↑ and ↓ move
   * the selection, Home and End go to the ends.
   */
  let {
    selected,
    onSelect,
    class: className,
  }: {
    /** The id of the machine on show. */
    selected: string | undefined;
    onSelect: (id: string) => void;
    class?: string;
  } = $props();

  const { machines, machineStats } = useApp();

  const FIGURES: readonly LoadFigure[] = ['ram', 'cpu'];

  let list: HTMLElement;

  const wordsOf = (m: MachineEntry): string => {
    const status = machines.shown(m);
    const stats = machineStats.reading(m.id);
    if (status !== 'on') return machineState({ name: m.name, status }).label;
    return stats ? loadWords(stats, FIGURES) : 'no readings';
  };

  const select = (id: string): void => {
    onSelect(id);
    list.querySelector<HTMLElement>(`[data-machine-row="${CSS.escape(id)}"]`)?.focus();
  };

  const onkeydown = (event: KeyboardEvent): void => {
    const all = machines.list;
    const at = all.findIndex((m) => m.id === selected);
    const last = all.length - 1;
    const to =
      event.key === 'ArrowDown'
        ? Math.min(at + 1, last)
        : event.key === 'ArrowUp'
          ? Math.max(at - 1, 0)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (to === null || last < 0) return;
    event.preventDefault();
    select(all[to]!.id);
  };
</script>

<div class={cn('machine-rows p-2 text-xs', className)}>
  <div
    class="text-muted-foreground grid grid-cols-subgrid px-2 pb-1 text-[0.6875rem]"
    aria-hidden="true"
  >
    <span>Machine</span>
    {#each FIGURES as figure (figure)}<span class="text-right">{FIGURE_LABELS[figure]}</span>{/each}
  </div>
  <div
    bind:this={list}
    class="grid grid-cols-subgrid gap-y-0.5"
    role="listbox"
    aria-label="Machines"
    tabindex="-1"
    {onkeydown}
  >
    {#each machines.list as m (m.id)}
      {@const status = machines.shown(m)}
      {@const shown = machineState({ name: m.name, status })}
      {@const stats = status === 'on' ? machineStats.reading(m.id) : null}
      <!-- The list itself hears the keys. -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        role="option"
        tabindex={m.id === selected ? 0 : -1}
        aria-selected={m.id === selected}
        aria-label="{machineLabel(m)}: {wordsOf(m)}"
        class={cn(
          'focus-visible:ring-ring/50 grid h-8 cursor-default grid-cols-subgrid items-center rounded-md px-2 outline-none select-none focus-visible:ring-2 focus-visible:ring-inset',
          m.id === selected ? 'bg-accent' : 'hover:bg-muted/60',
        )}
        data-machine-row={m.id}
        onclick={() => select(m.id)}
      >
        <span class="flex min-w-0 items-center gap-1.5">
          <MachineIcon decorative machineId={m.id} />
          <span class="truncate">{machineLabel(m)}</span>
        </span>
        {#if status === 'on'}
          {#each FIGURES as figure (figure)}
            {@const percent = stats ? figurePercent(stats, figure) : null}
            <span
              {...toned(
                percent === null ? 'neutral' : usageTone(percent),
                'flex justify-end text-right',
              )}
            >
              <Percent {percent} />
            </span>
          {/each}
        {:else}
          <span
            class={cn(
              'col-span-2 truncate text-right',
              shown.tone === 'red'
                ? 'text-danger-700 dark:text-danger-400'
                : 'text-muted-foreground',
            )}>{shown.label}</span
          >
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  /* The heads and every row share its columns. */
  .machine-rows {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    column-gap: 0.75rem;
    align-content: start;
  }
  .machine-rows > :global(*),
  .machine-rows :global([role='option']) {
    grid-column: 1 / -1;
  }
</style>
