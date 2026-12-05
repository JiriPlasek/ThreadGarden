<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import type { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * One editor group (editor groups spec §1): its tab row above its content.
   * A press or the focus inside it makes it the focused group. While a tab
   * of its level is dragged over it, it shows where the tab would go: the
   * half of it a new group would take (an edge), all of it (its middle), or
   * a mark between two tabs of its row.
   */
  let {
    id,
    drag,
    focused,
    onFocus,
    focusTick = 0,
    tabRow,
    children,
  }: {
    id: string;
    drag?: TabDrag;
    /** This is its level's focused group. */
    focused: boolean;
    onFocus: () => void;
    /** Bumped (see `LayoutState.focusTick`): the focused group takes the keyboard focus. */
    focusTick?: number;
    tabRow?: Snippet;
    children: Snippet;
  } = $props();

  let content = $state<HTMLElement | null>(null);
  let lastTick = untrack(() => focusTick);
  $effect(() => {
    const tick_ = focusTick;
    if (tick_ === lastTick) return;
    lastTick = tick_;
    if (!untrack(() => focused)) return;
    // After the view settled: an editor, else a text box, else the panel itself.
    void tick().then(() => {
      const el = content;
      if (!el) return;
      const first = (selector: string) =>
        [...el.querySelectorAll<HTMLElement>(selector)].find((x) => reachable(el, x));
      const target =
        first('.cm-content') ??
        first('textarea, [contenteditable="true"]') ??
        first('[role="tabpanel"]');
      target?.focus({ preventScroll: true });
    });
  });

  /**
   * Whether `x`, inside this group's content `root`, is what the group shows:
   * not hidden, and (a chat's own groups inside a chat group) only in the
   * focused group at each level below this one.
   */
  const reachable = (root: HTMLElement, x: HTMLElement): boolean => {
    for (let n: HTMLElement | null = x; n && n !== root; n = n.parentElement) {
      if (n.hidden || n.classList.contains('hidden')) return false;
      if (n.hasAttribute('data-layout-group') && !n.hasAttribute('data-focused')) return false;
    }
    return true;
  };

  const target = $derived(drag?.target?.group === id ? drag.target : null);
  const zone = $derived(target?.kind === 'zone' ? target.zone : null);
  /** Where the preview sits over the content, by zone. */
  const AREAS = {
    left: 'left:0;top:0;width:50%;height:100%',
    right: 'left:50%;top:0;width:50%;height:100%',
    top: 'left:0;top:0;width:100%;height:50%',
    bottom: 'left:0;top:50%;width:100%;height:50%',
    middle: 'left:0;top:0;width:100%;height:100%',
  } as const;
  /** The preview stays in the page once shown, so it glides from zone to zone. */
  let lastZone = $state<keyof typeof AREAS>('middle');
  $effect(() => {
    if (zone) lastZone = zone;
  });

  const noop = { destroy: () => {} };
  const register = (node: HTMLElement, gid: string) => (drag ? drag.group(node, gid) : noop);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  use:register={id}
  data-layout-group={id}
  data-focused={focused || undefined}
  class="relative flex min-h-0 min-w-0 flex-1 flex-col"
  onpointerdowncapture={() => {
    if (!focused) onFocus();
  }}
  onfocusin={() => {
    if (!focused) onFocus();
  }}
>
  {#if tabRow}
    <div data-group-tabrow class="relative shrink-0">
      {@render tabRow()}
      {#if target?.kind === 'tabs'}
        <div
          data-drop-mark
          aria-hidden="true"
          class="bg-link pointer-events-none absolute top-1 bottom-1 z-20 w-0.5 rounded-full"
          style:left="{Math.max(0, target.x - 1)}px"
        ></div>
      {/if}
    </div>
  {/if}
  <div class="relative flex min-h-0 min-w-0 flex-1 flex-col" data-group-content bind:this={content}>
    {@render children()}
    {#if drag?.source}
      <!-- The accent, faint, with its outline: the content stays readable in every look.
           Over the chat's scrim (z-20), under a Files or Activity drawer (z-30). -->
      <div
        data-drop-preview={zone ?? undefined}
        aria-hidden="true"
        class={cn(
          'bg-link/10 ring-link/70 pointer-events-none absolute z-[25] rounded-sm ring-2 ring-inset transition-[left,top,width,height,opacity] duration-100 ease-out motion-reduce:transition-none',
          zone ? 'opacity-100' : 'opacity-0',
        )}
        style={AREAS[zone ?? lastZone]}
      ></div>
    {/if}
  </div>
</div>
