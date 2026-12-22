<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import { cn } from '#lib/utils.js';

  /**
   * The card an item of the bottom bar shows on hover and on focus: its whole
   * story (`children`). `trigger` is the item's button and takes the props it
   * is given. `gone`: the button gave way just now; nothing tells that the
   * pointer left it, so its card is closed from here.
   */
  let {
    trigger,
    children,
    gone = false,
    class: className,
  }: {
    trigger: Snippet<[Record<string, unknown>]>;
    children: Snippet;
    gone?: boolean;
    class?: string;
  } = $props();

  let open = $state(false);
  $effect(() => {
    if (gone) open = false;
  });
</script>

<Tooltip.Root bind:open disabled={gone}>
  <Tooltip.Trigger>
    {#snippet child({ props })}{@render trigger(props)}{/snippet}
  </Tooltip.Trigger>
  <Tooltip.Content
    side="top"
    sideOffset={6}
    collisionPadding={8}
    arrowClasses="hidden"
    class={cn(
      'bg-popover text-popover-foreground ring-foreground/10 block max-w-sm rounded-md px-3 py-2 shadow-md ring-1',
      className,
    )}
  >
    {@render children()}
  </Tooltip.Content>
</Tooltip.Root>
