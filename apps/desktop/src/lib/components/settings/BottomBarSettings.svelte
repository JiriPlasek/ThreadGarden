<script lang="ts">
  import EyeIcon from '@lucide/svelte/icons/eye';
  import EyeOffIcon from '@lucide/svelte/icons/eye-off';
  import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
  import { tick } from 'svelte';
  import { ItemDrag } from '#lib/bar/item-drag.svelte.js';
  import {
    BAR_LABELS,
    BAR_LISTS,
    isAtFirst,
    LIST_LABELS,
    listOf,
    type BarItemId,
    type BarLook,
  } from '#lib/bar/items.js';
  import { listPlaceAt, type BarPlace } from '#lib/bar/place-at.js';
  import ItemGhost from '#lib/components/bar/ItemGhost.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { FIGURE_LABELS, LOAD_FIGURES } from '#lib/format/machine-usage.js';
  import { panelHeadingClass } from '#lib/settings/classes.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * Settings → Bottom bar: what is on it and in which order, by three lists to
   * drag between, and how a machine looks there. It is the arrangement that
   * dragging on the bar itself changes, and like that it applies at once: Save
   * has nothing to do with it, and Cancel undoes nothing.
   *
   * With the keyboard, ↑ and ↓ on an item's grip move it within its list, ← and
   * → to the next one; a live region says where it is then.
   */
  const { bottomBar } = useApp();

  const LOOKS: { id: BarLook; label: string }[] = [
    { id: 'figures', label: 'Icons and figures' },
    { id: 'bars', label: 'Little bars' },
  ];

  const setup = $derived(bottomBar.setup);

  let lists: HTMLElement;
  let said = $state('');

  const drag = new ItemDrag<BarItemId, BarPlace>({
    at: (x, y, item) => listPlaceAt(lists, x, y, item),
    move: (item, to) => bottomBar.try(item, to.list, to.before),
    drop: bottomBar.keep,
    putBack: bottomBar.putBack,
  });
  $effect(() => drag.cancel);

  /** Says where `item` is now, and keeps the focus on the same button of it: its row was made anew. */
  const moved = async (item: BarItemId, button: 'grip' | 'eye'): Promise<void> => {
    const list = listOf(setup, item);
    const i = setup[list].indexOf(item);
    said = `${BAR_LABELS[item]}: ${LIST_LABELS[list]}, ${i + 1} of ${setup[list].length}`;
    await tick();
    lists
      .querySelector<HTMLElement>(`[data-bar-row="${item}"] [data-row-button="${button}"]`)
      ?.focus();
  };

  const keyed = (e: KeyboardEvent, item: BarItemId): void => {
    const list = listOf(setup, item);
    const i = setup[list].indexOf(item);
    const down = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const over = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if ((!down && !over) || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (down) {
      // Before the one it changes places with, or before the one after that.
      const at = down < 0 ? i - 1 : i + 2;
      if (at >= 0 && at <= setup[list].length) bottomBar.place(item, list, setup[list][at] ?? null);
    } else {
      const next = BAR_LISTS[BAR_LISTS.indexOf(list) + over];
      // At the same height, as far as that list goes.
      if (next) bottomBar.place(item, next, setup[next][i] ?? null);
    }
    void moved(item, 'grip');
  };

  const toggle = (item: BarItemId): void => {
    if (listOf(setup, item) === 'hidden') bottomBar.show(item);
    else bottomBar.hide(item);
    void moved(item, 'eye');
  };
</script>

<section class="grid gap-3" aria-labelledby="settings-bottom-bar">
  <div>
    <h3 id="settings-bottom-bar" tabindex="-1" class={panelHeadingClass}>Bottom bar</h3>
    <p class="text-muted-foreground text-xs">
      Drag items between the lists, or along the bar itself. Changes apply at once. An item takes
      room only while it has something to show, such as an update or a running process.
    </p>
  </div>

  <div class="grid gap-2 sm:grid-cols-3" bind:this={lists}>
    {#each BAR_LISTS as list (list)}
      <div class="flex min-h-20 min-w-0 flex-col rounded-md border p-1.5" data-bar-list={list}>
        <h4 class="text-muted-foreground px-1 pb-1 text-xs" id="bar-list-{list}">
          {LIST_LABELS[list]}
        </h4>
        <ul class="grid gap-0.5" aria-labelledby="bar-list-{list}">
          {#each bottomBar.shown[list] as item (item)}
            {@const label = BAR_LABELS[item]}
            <li
              class="hover:bg-accent flex h-7 cursor-grab items-center gap-1 rounded text-sm data-dragged:opacity-40"
              data-bar-row={item}
              data-dragged={drag.item === item || undefined}
              onpointerdown={(e) => drag.press(e, item, lists)}
            >
              <button
                type="button"
                class="text-muted-foreground focus-visible:ring-ring/50 flex h-7 w-5 shrink-0 cursor-grab items-center justify-center rounded outline-none focus-visible:ring-2"
                aria-label="Move {label}"
                title="Drag, or press an arrow key"
                data-row-button="grip"
                onkeydown={(e) => keyed(e, item)}
              >
                <GripVerticalIcon class="size-3.5" aria-hidden="true" />
              </button>
              <span class="min-w-0 flex-1 truncate" title={label}>{label}</span>
              <button
                type="button"
                class="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex size-7 shrink-0 items-center justify-center rounded outline-none focus-visible:ring-2"
                aria-label="{list === 'hidden' ? 'Show' : 'Hide'} {label}"
                title={list === 'hidden' ? 'Show' : 'Hide'}
                data-row-button="eye"
                onclick={() => toggle(item)}
              >
                {#if list === 'hidden'}
                  <EyeOffIcon class="size-3.5" aria-hidden="true" />
                {:else}
                  <EyeIcon class="size-3.5" aria-hidden="true" />
                {/if}
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/each}
  </div>
  <p class="sr-only" role="status">{said}</p>

  <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
    <fieldset class="flex items-center gap-3">
      <legend class="text-muted-foreground float-left mr-3 text-xs">Machines show</legend>
      {#each LOAD_FIGURES as figure (figure)}
        {@const shown = setup.figures.includes(figure)}
        <label class="flex items-center gap-1.5">
          <!-- One figure always stays. -->
          <input
            type="checkbox"
            checked={shown}
            disabled={shown && setup.figures.length === 1}
            onchange={(e) => bottomBar.setFigure(figure, e.currentTarget.checked)}
          />
          {FIGURE_LABELS[figure]}
        </label>
      {/each}
    </fieldset>
    <fieldset class="flex items-center gap-1.5">
      <legend class="sr-only">How a machine looks</legend>
      {#each LOOKS as look (look.id)}
        <label
          class="has-[:focus-visible]:ring-ring/50 has-[:checked]:border-foreground/60 relative flex h-7 items-center rounded-md border px-2 text-xs has-[:focus-visible]:ring-2"
        >
          <input
            type="radio"
            name="bar-look"
            class="sr-only"
            value={look.id}
            checked={setup.look === look.id}
            onchange={() => bottomBar.setLook(look.id)}
          />
          {look.label}
        </label>
      {/each}
    </fieldset>
    <Button
      variant="outline"
      size="sm"
      class="ml-auto"
      disabled={isAtFirst(setup)}
      onclick={bottomBar.reset}
    >
      Reset
    </Button>
  </div>
</section>

{#if drag.item}
  <ItemGhost ghost={drag.ghost} label={BAR_LABELS[drag.item]} />
{/if}
