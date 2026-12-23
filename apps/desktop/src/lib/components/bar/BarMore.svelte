<script lang="ts">
  import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
  import { Popover } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { BAR_LABELS, type BarItemId } from '#lib/bar/items.js';
  import { cn } from '#lib/utils.js';
  import { barButton } from './MachineChip.svelte';

  /**
   * "⋯" at the end of the bottom bar: a small panel with the items the bar has
   * no room for (`away`), in full and working (`item` draws one). There only
   * while an item is away; the sample beside it tells the bar how wide it is.
   *
   * It closes (`close`) once a click in it leads elsewhere: it would lie over
   * the dialog that opened.
   */
  let { away, item }: { away: readonly BarItemId[]; item: Snippet<[BarItemId]> } = $props();

  const names = $derived(away.map((id) => BAR_LABELS[id]).join(', '));

  let open = $state(false);
  export const close = (): void => {
    open = false;
  };
  /** Each item's button leads elsewhere, but for one that opens a list of its own right there. */
  const clicked = (e: MouseEvent): void => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    if (button && !button.hasAttribute('aria-haspopup')) close();
  };
</script>

{#if away.length > 0}
  <Popover.Root bind:open>
    <Popover.Trigger
      class={cn(barButton, 'text-muted-foreground hover:text-foreground')}
      aria-label="More on the bar: {names}"
      title={names}
    >
      <EllipsisIcon class="size-3.5" aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content
        side="top"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        role="dialog"
        aria-label="More on the bar"
        onclick={clicked}
        class="bg-popover text-popover-foreground ring-foreground/10 z-50 grid max-w-[min(28rem,calc(100vw_-_1rem))] gap-0.5 rounded-md p-2 text-xs whitespace-nowrap shadow-md ring-1 outline-none"
      >
        {#each away as id (id)}
          <div class="panel flex min-h-7 min-w-0 items-center justify-between gap-6">
            <span class="text-muted-foreground shrink-0">{BAR_LABELS[id]}</span>
            <div class="flex min-w-0 items-center">{@render item(id)}</div>
          </div>
        {/each}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
{/if}
<div class="invisible absolute top-0 left-0 flex h-0 overflow-hidden" aria-hidden="true">
  <span class={barButton} data-probe="more"><EllipsisIcon class="size-3.5" /></span>
</div>

<style>
  /* The panel has room for the full form, and nothing is moved in it. */
  .panel :global([data-brief]),
  .panel :global([data-bar-grip]) {
    display: none;
  }
</style>
