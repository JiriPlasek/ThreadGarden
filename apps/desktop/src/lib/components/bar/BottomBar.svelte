<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { fitBar, type BarFit } from '#lib/bar/fit.js';
  import { ItemDrag } from '#lib/bar/item-drag.svelte.js';
  import { BAR_LABELS, type BarItemId } from '#lib/bar/items.js';
  import { measureBar } from '#lib/bar/measure.js';
  import { barItemOf, barPlaceAt, barPlaceBeside, type BarPlace } from '#lib/bar/place-at.js';
  import UsageMeter from '#lib/components/layout/UsageMeter.svelte';
  import ProcessesIndicator from '#lib/components/processes/ProcessesIndicator.svelte';
  import type { ShownRun } from '#lib/components/processes/ProcessesList.svelte';
  import ProcessOutputDialog from '#lib/components/processes/ProcessOutputDialog.svelte';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import UpdateConfirm from '#lib/components/UpdateConfirm.svelte';
  import UpdateNotice from '#lib/components/UpdateNotice.svelte';
  import { useApp } from '#lib/state/context.js';
  import { cn } from '#lib/utils.js';
  import BarAgentCounts from './BarAgentCounts.svelte';
  import BarAgents from './BarAgents.svelte';
  import BarConnection from './BarConnection.svelte';
  import BarForecast from './BarForecast.svelte';
  import BarGit from './BarGit.svelte';
  import BarMachines from './BarMachines.svelte';
  import BarMenu from './BarMenu.svelte';
  import BarMore from './BarMore.svelte';
  import BarPower from './BarPower.svelte';
  import BarScheduled from './BarScheduled.svelte';
  import BarSpend from './BarSpend.svelte';
  import BarStopAll from './BarStopAll.svelte';
  import ItemGhost from './ItemGhost.svelte';

  /**
   * The bottom bar (bottom bar design): the items the user put on it
   * (`BottomBarState`), the left side's from the left, the right side's at the
   * right, the free space between.
   *
   * When they don't all fit, some give way (`fitBar`), by what they measure
   * (`measureBar`): in the page `data-short` on the bar leaves out what is
   * marked `data-words` (and shows what is marked `data-brief`), and
   * `data-folded` takes an item or a machine off it. What went to "⋯" stays
   * here unseen, to be measured, and shows a second time in that panel. The
   * bar is measured again when its width or the text size changes, and when
   * what is on it does; both before the browser paints, so nothing wrong is
   * ever seen, and in about a millisecond (the rules below are written for it).
   *
   * Each item is moved in the page, never made anew, when it changes its place.
   * An item with nothing to show leaves its element empty, and that takes no
   * room. Dialogs belong to the bar, not to the item that opens them: a
   * process's output outlasts the process.
   *
   * A drag moves an item along the bar and across the free space (`ItemDrag`,
   * `barPlaceAt`); a right-click offers the same and more (`BarMenu`).
   */
  const { bottomBar } = useApp();

  const SPACE = 'space';
  const row = $derived([...bottomBar.shown.left, SPACE, ...bottomBar.shown.right] as const);

  let footer: HTMLElement;
  /** Text as wide as the font makes it: it tells when the font or the interface size changes. */
  let sample: HTMLElement;
  let fit = $state.raw<BarFit | null>(null);
  /** How many machines have a chip of their own; all, until something had to fold. */
  const machinesShown = $derived(fit && fit.folded > 0 ? fit.machines : Infinity);
  const away = $derived(fit?.away ?? []);

  /** Without a width (the window is minimised) the bar stays as it was. */
  const refit = (): void => {
    const widths = measureBar(footer);
    if (widths) fit = fitBar(widths, fit);
  };

  /** Whether a change can have changed a width: a figure with a room of its own doesn't. */
  const matters = ({ target }: MutationRecord): boolean =>
    !(target instanceof Element ? target : target.parentElement)?.closest('[data-fixed]');

  onMount(() => {
    refit();
    const resized = new ResizeObserver(refit);
    resized.observe(footer);
    resized.observe(sample);
    const changed = new MutationObserver((records) => {
      if (records.some(matters)) refit();
    });
    changed.observe(footer, { childList: true, characterData: true, subtree: true });
    // On the element itself: the menu's props have a `pointerdown` of their own.
    footer.addEventListener('pointerdown', pressed);
    footer.addEventListener('keydown', keyed);
    return () => {
      drag.cancel();
      resized.disconnect();
      changed.disconnect();
    };
  });

  const drag = new ItemDrag<BarItemId, BarPlace>({
    at: (x, _y, item) => barPlaceAt(footer, x, item),
    move: (item, to) => bottomBar.try(item, to.list, to.before),
    drop: bottomBar.keep,
    putBack: bottomBar.putBack,
  });

  const under = (e: Event, selector: string): HTMLElement | null =>
    e.target instanceof Element ? e.target.closest<HTMLElement>(selector) : null;

  /** A press on an item may drag it, but for what drags by itself (an agent's chip). */
  const pressed = (e: PointerEvent): void => {
    const item = barItemOf(e.target);
    if (item && !under(e, '[data-own-drag]')) drag.press(e, item, footer);
  };

  /** ← and → on an item's grip move it a place further. */
  const keyed = async (e: KeyboardEvent): Promise<void> => {
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : null;
    const grip = under(e, '[data-bar-grip]');
    const item = barItemOf(grip);
    if (!by || !grip || !item || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const to = barPlaceBeside(footer, item, by);
    if (!to) return;
    bottomBar.place(item, to.list, to.before);
    await tick();
    // It was moved in the page, and that takes the focus away.
    grip.focus();
  };

  /** Running agents gives way to all others, then the limits are cut; nothing else is. */
  const GIVES: Partial<Record<BarItemId, string>> = {
    agents: 'min-w-0 shrink-[1000]',
    limits: 'min-w-0 shrink self-stretch overflow-clip px-0.5',
  };

  let more = $state<BarMore>();
  let output = $state.raw<ShownRun | null>(null);
  let updateConfirm = $state<UpdateConfirm>();
</script>

{#snippet item(id: BarItemId)}
  {#if id === 'machines'}
    <BarMachines shown={machinesShown} />
  {:else if id === 'agentCounts'}
    <BarAgentCounts />
  {:else if id === 'agents'}
    <BarAgents />
  {:else if id === 'connection'}
    <BarConnection />
  {:else if id === 'power'}
    <BarPower />
  {:else if id === 'git'}
    <BarGit />
  {:else if id === 'scheduled'}
    <BarScheduled />
  {:else if id === 'spend'}
    <BarSpend />
  {:else if id === 'forecast'}
    <BarForecast />
  {:else if id === 'updates'}
    <UpdateNotice onRestart={() => updateConfirm?.ask()} />
  {:else if id === 'processes'}
    <ProcessesIndicator
      onOpened={() => more?.close()}
      onShowOutput={(shown) => {
        output = shown;
        more?.close();
      }}
    />
  {:else if id === 'limits'}
    <UsageMeter />
  {:else if id === 'stopAll'}
    <BarStopAll />
  {/if}
{/snippet}

<Tooltip.Provider delayDuration={400}>
  <BarMenu>
    {#snippet children(props)}
      <footer
        {...props}
        bind:this={footer}
        class="bar relative flex h-8 shrink-0 items-center gap-1 overflow-clip border-t pr-1 pl-1.5 text-xs whitespace-nowrap"
        data-short={fit?.short || undefined}
      >
        {#if bottomBar.ready}
          {#each row as id (id)}
            {#if id === SPACE}
              <div class="min-w-0 flex-1 self-stretch" data-bar-space></div>
            {:else}
              <div
                class={cn(
                  'group/bar-item flex items-center gap-0.5 empty:hidden data-dragged:opacity-40',
                  GIVES[id] ?? 'shrink-0',
                )}
                data-bar-item={id}
                data-folded={away.includes(id) || undefined}
                data-dragged={drag.item === id || undefined}
              >
                {@render item(id)}
              </div>
            {/if}
          {/each}
          <BarMore bind:this={more} {away} {item} />
        {/if}
        <span
          bind:this={sample}
          class="invisible absolute top-0 left-0 max-h-0 overflow-hidden"
          aria-hidden="true">0123456789 The bottom bar</span
        >
      </footer>
    {/snippet}
  </BarMenu>
</Tooltip.Provider>

{#if drag.item}
  <ItemGhost ghost={drag.ghost} label={BAR_LABELS[drag.item]} />
{/if}

<ProcessOutputDialog bind:shown={output} />
<UpdateConfirm bind:this={updateConfirm} />

<style>
  footer[data-short] :global([data-words]),
  footer:not([data-short]) :global([data-brief]) {
    display: none;
  }
  /* Out of sight but still laid out: measuring it would otherwise mean laying it out anew each time. */
  footer :global([data-folded]) {
    position: absolute;
    left: 0;
    width: max-content;
    visibility: hidden;
  }
  /* Says which children: `> *` would restyle everything on the bar each time. */
  :global(footer[data-measuring] > [data-bar-item]) {
    flex-shrink: 0;
  }
</style>
