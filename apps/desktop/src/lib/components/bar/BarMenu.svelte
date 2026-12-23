<script lang="ts">
  import type { Snippet } from 'svelte';
  import { BAR_ITEMS, BAR_LABELS, listOf, type BarItemId } from '#lib/bar/items.js';
  import { barItemOf } from '#lib/bar/place-at.js';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * The bottom bar's right-click menu: hide the item under the pointer (with
   * the keyboard's menu key: the one with the focus) or move it to the other
   * side, show and hide any, and the way to all of it in Settings. `children`
   * is the bar and takes the props it is given.
   */
  let { children }: { children: Snippet<[Record<string, unknown>]> } = $props();

  const { bottomBar, interaction } = useApp();

  let clicked = $state<BarItemId | null>(null);
  /** From the pointer to the bar's upper side: the menu stands on the bar, so what it changes is seen. */
  let above = $state(0);
  const asked = (e: MouseEvent & { currentTarget: HTMLElement }): void => {
    clicked = barItemOf(e.target);
    above = e.clientY - e.currentTarget.getBoundingClientRect().top;
  };

  const list = $derived(clicked ? listOf(bottomBar.setup, clicked) : 'hidden');
  /** The item the menu is about; none on the free space, and once it is hidden. */
  const item = $derived(list === 'hidden' ? null : clicked);

  /** To the other side, next to where it was: just across the free space. */
  const cross = (id: BarItemId): void => {
    if (list === 'right') bottomBar.place(id, 'left', null);
    else bottomBar.place(id, 'right', bottomBar.setup.right[0] ?? null);
  };

  const customize = (): void => {
    interaction.settingsSection = 'bottomBar';
    interaction.settingsOpen = true;
  };
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger oncontextmenu={asked}>
    {#snippet child({ props })}
      <!-- The bar itself takes no focus, only what is on it. -->
      {@render children({ ...props, tabindex: undefined })}
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Content
    side="top"
    sideOffset={above + 4}
    class="min-w-48"
    aria-label="The bottom bar"
  >
    {#if item}
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => bottomBar.hide(item)}>
        Hide {BAR_LABELS[item]}
      </ContextMenu.Item>
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => cross(item)}>
        Move to the {list === 'right' ? 'left' : 'right'} side
      </ContextMenu.Item>
      <ContextMenu.Separator />
    {/if}
    {#each BAR_ITEMS as id (id)}
      <ContextMenu.CheckboxItem
        class="py-1 text-xs"
        bind:checked={
          () => listOf(bottomBar.setup, id) !== 'hidden',
          (on) => (on ? bottomBar.show(id) : bottomBar.hide(id))
        }
      >
        {BAR_LABELS[id]}
      </ContextMenu.CheckboxItem>
    {/each}
    <ContextMenu.Separator />
    <ContextMenu.Item class="py-1 text-xs" onSelect={customize}>Customize the bar…</ContextMenu.Item
    >
  </ContextMenu.Content>
</ContextMenu.Root>
