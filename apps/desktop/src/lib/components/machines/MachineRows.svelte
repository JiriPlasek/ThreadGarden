<script lang="ts">
  import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
  import { tick } from 'svelte';
  import { ItemDrag } from '#lib/bar/item-drag.svelte.js';
  import { rowsPassed } from '#lib/bar/place-at.js';
  import ItemGhost from '#lib/components/bar/ItemGhost.svelte';
  import Percent from '#lib/components/bar/Percent.svelte';
  import { toned } from '#lib/components/bar/tone.js';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import {
    FIGURE_LABELS,
    figurePercent,
    loadWords,
    usageTone,
    type LoadFigure,
  } from '#lib/format/machine-usage.js';
  import { ariaKeyShortcuts, formatShortcut, shortcut } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Machines window's list: every machine in the user's order with its RAM
   * and CPU, or its state while it isn't on. A single-select list: ↑ and ↓ move
   * the selection, Home and End go to the ends.
   *
   * The order is made here, for every place that lists machines: by dragging a
   * row, with Alt+↑ and Alt+↓ or by the right-click menu. A live region says
   * where the machine stands then.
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
  const MOVES = shortcut('machine-move').combos;

  /** Null once the window is gone, which a drag or the menu may outlive by a moment. */
  let list: HTMLElement | null = null;
  let said = $state('');

  const ids = $derived(machines.list.map((m) => m.id));
  const at = $derived(selected === undefined ? -1 : ids.indexOf(selected));
  const last = $derived(ids.length - 1);
  const nameOf = (id: string): string => {
    const m = machines.get(id);
    return m ? machineLabel(m) : '';
  };

  const wordsOf = (m: MachineEntry): string => {
    const status = machines.shown(m);
    const stats = machineStats.reading(m.id);
    if (status !== 'on') return machineState({ name: m.name, status }).label;
    return stats ? loadWords(stats, FIGURES) : 'no readings';
  };

  const rowOf = (id: string): HTMLElement | null =>
    list?.querySelector<HTMLElement>(`[data-machine-row="${CSS.escape(id)}"]`) ?? null;

  const select = (id: string): void => {
    onSelect(id);
    rowOf(id)?.focus();
  };

  /** Back to the machine on show: a press takes the focus, and a row moved in the page loses it. */
  const refocus = (): void => {
    void tick().then(() => {
      if (selected !== undefined) rowOf(selected)?.focus({ preventScroll: true });
    });
  };

  const drag = new ItemDrag<string, { before: string | null }>({
    at: (_x, y, id) => {
      const rows = [...(list?.querySelectorAll<HTMLElement>('[data-machine-row]') ?? [])];
      const others = rows.filter((el) => el.dataset.machineRow !== id);
      const k = rowsPassed(others, y);
      if (rows[k]?.dataset.machineRow === id) return null;
      return { before: others[k]?.dataset.machineRow ?? null };
    },
    move: (id, { before }) => {
      machines.order.try(id, before);
      // A list that scrolls goes on under the pointer at its edge: the rows' scroll margin leaves
      // the next one in sight.
      void tick().then(() => rowOf(id)?.scrollIntoView({ block: 'nearest' }));
    },
    drop: () => {
      machines.order.keep();
      refocus();
    },
    putBack: () => {
      machines.order.putBack();
      refocus();
    },
  });
  $effect(() => drag.cancel);

  /** Moves machine `id` a place up (-1) or down (1), if there is one. */
  const step = async (id: string, by: 1 | -1): Promise<void> => {
    const to = ids.indexOf(id) + by;
    if (to < 0 || to > last) return;
    said = `${nameOf(id)}: ${to + 1} of ${ids.length}`;
    // Before the one it changes places with, or before the one after that.
    machines.order.place(id, ids[by < 0 ? to : to + 1] ?? null);
    await tick();
    // A row that is moved in the page loses the focus.
    rowOf(id)?.focus();
  };

  const onkeydown = (e: KeyboardEvent): void => {
    if (at < 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const to = by
      ? Math.min(last, Math.max(0, at + by))
      : e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? last
          : null;
    if (to === null || (e.altKey && !by)) return;
    e.preventDefault();
    if (e.altKey && by) void step(ids[at]!, by);
    else select(ids[to]!);
  };

  /** The menu is about the machine under the pointer, which is on show from then on. */
  const asked = (e: MouseEvent): void => {
    const row = (e.target as Element).closest<HTMLElement>('[data-machine-row]');
    if (row) select(row.dataset.machineRow!);
  };
</script>

{#snippet move(label: string, by: 1 | -1)}
  <ContextMenu.Item
    class="py-1 text-xs"
    disabled={at + by < 0 || at + by > last}
    onSelect={() => void step(ids[at]!, by)}
  >
    {label}
    <ContextMenu.Shortcut aria-hidden="true">
      {formatShortcut(MOVES[by < 0 ? 0 : 1]!)}
    </ContextMenu.Shortcut>
  </ContextMenu.Item>
{/snippet}

<div class={cn('machine-rows p-2 text-xs', className)}>
  <div
    class="text-muted-foreground grid grid-cols-subgrid px-2 pb-1 text-[0.6875rem]"
    aria-hidden="true"
  >
    <span>Machine</span>
    {#each FIGURES as figure (figure)}<span class="text-right">{FIGURE_LABELS[figure]}</span>{/each}
  </div>
  <!-- One machine has nothing to order. -->
  <ContextMenu.Root>
    <ContextMenu.Trigger disabled={last < 1} oncontextmenu={asked}>
      {#snippet child({ props })}
        <div
          {...props}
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
              aria-keyshortcuts={last < 1 ? undefined : ariaKeyShortcuts(MOVES)}
              class={cn(
                'focus-visible:ring-ring/50 group grid h-8 scroll-my-9 cursor-default grid-cols-subgrid items-center rounded-md px-2 outline-none select-none focus-visible:ring-2 focus-visible:ring-inset data-dragged:opacity-40',
                m.id === selected ? 'bg-accent' : 'hover:bg-muted/60',
              )}
              data-machine-row={m.id}
              data-dragged={drag.item === m.id || undefined}
              onclick={() => select(m.id)}
              onpointerdown={(e) => {
                if (list && last > 0) drag.press(e, m.id, list);
              }}
            >
              <span class="flex min-w-0 items-center gap-1.5">
                {#if last > 0}
                  <span
                    class="text-muted-foreground -ml-1 shrink-0 cursor-grab opacity-50 group-hover:opacity-100"
                    title="Drag, or press {MOVES.map((c) => formatShortcut(c)).join(' or ')}"
                    data-grip
                  >
                    <GripVerticalIcon class="size-3.5" aria-hidden="true" />
                  </span>
                {/if}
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
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Content
      class="min-w-40"
      aria-label={selected === undefined ? undefined : nameOf(selected)}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        refocus();
      }}
    >
      {@render move('Move up', -1)}
      {@render move('Move down', 1)}
    </ContextMenu.Content>
  </ContextMenu.Root>
  <p class="sr-only" role="status">{said}</p>
</div>

{#if drag.item !== null}
  <ItemGhost ghost={drag.ghost} label={nameOf(drag.item)} />
{/if}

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
