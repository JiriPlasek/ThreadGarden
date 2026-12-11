<script lang="ts">
  import BanIcon from '@lucide/svelte/icons/ban';
  import { ContextMenu } from 'bits-ui';
  import { TAB_COLORS, type TabColor } from '#lib/state/tab-colors.svelte.js';

  /**
   * The colours in a chat tab's menu (tab colours spec): no colour, then each
   * of `TAB_COLORS`, the one in use ringed. Radio items of the menu, so its
   * arrow keys and letters reach them.
   */
  let { color, onPick }: { color: TabColor | null; onPick: (color: TabColor | null) => void } =
    $props();

  const NONE = 'none';
  const names = Object.keys(TAB_COLORS) as TabColor[];
  const item =
    'focus:bg-accent group/color flex size-6 cursor-pointer items-center justify-center rounded-sm outline-hidden select-none';
</script>

<ContextMenu.RadioGroup
  aria-label="Tab colour"
  class="flex items-center px-0.5 py-0.5"
  value={color ?? NONE}
  onValueChange={(v) => onPick(v === NONE ? null : (v as TabColor))}
>
  <ContextMenu.RadioItem value={NONE} class={item} title="No colour" closeOnSelect>
    <BanIcon
      class="text-muted-foreground group-data-[state=checked]/color:text-foreground size-4"
      aria-hidden="true"
    />
    <span class="sr-only">No colour</span>
  </ContextMenu.RadioItem>
  {#each names as name (name)}
    {@const label = name[0]!.toUpperCase() + name.slice(1)}
    <ContextMenu.RadioItem value={name} class={item} title={label} closeOnSelect>
      <span
        class="group-data-[state=checked]/color:ring-foreground ring-offset-popover size-3.5 rounded-full ring-offset-2 group-data-[state=checked]/color:ring-2"
        style:background-color={TAB_COLORS[name]}
        data-swatch={name}
        aria-hidden="true"
      ></span>
      <span class="sr-only">{label}</span>
    </ContextMenu.RadioItem>
  {/each}
</ContextMenu.RadioGroup>
