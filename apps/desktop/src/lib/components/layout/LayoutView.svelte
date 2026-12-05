<script lang="ts" module>
  /** One arrow key press on a divider, in px (Shift: four times that). */
  const KEY_STEP_PX = 16;
</script>

<script lang="ts" generics="T extends { id: string }">
  import { untrack, type Snippet } from 'svelte';
  import { movedSizes, place, shownShares, type Divider } from '#lib/layout/geometry.js';
  import type { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import {
    minSize,
    nodeOf,
    type Group,
    type Layout,
    type LayoutState,
  } from '#lib/state/layout.svelte.js';
  import { formatCombos, shortcut } from '#lib/shortcuts.js';

  /**
   * One tab level's editor groups (editor groups spec §1): each group placed
   * by itself in the box (see `geometry.ts`: a change of the tree's shape
   * moves a group, never makes it again), with a divider between each pair.
   *
   * A divider drags (pointer capture; the sizes show at once and are kept on
   * release), takes the arrow keys along its split (Shift: bigger steps) and
   * Home/End, and makes its split's groups equal on a double-click. No group
   * gets smaller than its minimum (`GROUP_MIN_PX`, nested splits adding up).
   * When the box can't hold every group at its minimum, only the focused group
   * shows, filling it; the others stay mounted (their edits, scroll and
   * drafts kept), hidden, and come back once there is room.
   *
   * While a tab of this level is dragged, a ghost of it follows the pointer.
   */
  let {
    layout,
    group,
    drag,
    label = 'Resize groups',
  }: {
    layout: LayoutState<T>;
    /** One group's view (`GroupView`): `hidden` while the groups don't fit and it isn't the focused one. */
    group: Snippet<[Group<T>, { hidden: boolean }]>;
    drag?: TabDrag;
    label?: string;
  } = $props();

  let box = $state<HTMLElement | null>(null);
  let width = $state(0);
  let height = $state(0);
  /** A divider being dragged: its split's sizes shown meanwhile. */
  let live = $state.raw<{ split: string; sizes: number[] } | null>(null);
  let dragging = $state.raw<{
    divider: Divider;
    start: number;
    from: number[];
    extent: number;
    mins: number[];
  } | null>(null);

  /** The tree as shown: a divider being dragged shows its sizes before they are kept. */
  const root = $derived.by((): Layout<T> => {
    const r = layout.root;
    if (!live) return r;
    const l = live;
    const swap = (n: Layout<T>): Layout<T> =>
      n.kind === 'group'
        ? n
        : n.id === l.split
          ? { ...n, sizes: l.sizes }
          : { ...n, children: n.children.map(swap) };
    return swap(r);
  });
  const placement = $derived(place(root, { width, height }));
  const fits = $derived(
    (width === 0 || width >= minSize(root, 'width')) &&
      (height === 0 || height >= minSize(root, 'height')),
  );
  /**
   * The groups in the order they were first seen: a group's element never
   * moves in the page (that would lose its scroll), whatever its place.
   *
   * The trade-off: after a split to the left or top, the page's order (Tab,
   * a screen reader's reading) differs from the order on screen. Everything
   * numbered follows the screen (`layout.groups`, reading order: "group N"
   * labels, Ctrl+1–4), and each group's `aria-flowto` names the next one on
   * screen. Moving the elements instead would drop the focus and the scroll
   * of every chat and editor inside them.
   */
  let seen: string[] = [];
  const groups = $derived.by(() => {
    const all = placementGroups(root);
    const ids = new Set(all.map((g) => g.id));
    seen = [
      ...seen.filter((id) => ids.has(id)),
      ...all.map((g) => g.id).filter((id) => !seen.includes(id)),
    ];
    return [...all].sort((a, b) => seen.indexOf(a.id) - seen.indexOf(b.id));
  });
  /** Each group's next one on screen (reading order), for `aria-flowto`. */
  const next = $derived.by(() => {
    const order = placementGroups(root).map((g) => g.id);
    return new Map(order.slice(0, -1).map((id, i) => [id, order[i + 1]!]));
  });
  const placementGroups = (l: Layout<T>): Group<T>[] =>
    l.kind === 'group' ? [l] : l.children.flatMap(placementGroups);

  $effect(() => {
    if (!box) return;
    const observer = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      width = r.width;
      height = r.height;
    });
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    const f = fits;
    untrack(() => layout.setFits(f));
  });

  // A change of the tree (a group gone, a tab moved) ends a divider drag, unkept,
  // and a tab drag whose tab is no longer in the page (closed or split off meanwhile).
  $effect(() => {
    void layout.root;
    untrack(() => {
      dragging = null;
      live = null;
      drag?.check();
    });
  });

  const pct = (x: number): string => `${+(x * 100).toFixed(4)}%`;
  const rectStyle = (r: { x: number; y: number; w: number; h: number }): string =>
    `left:${pct(r.x)};top:${pct(r.y)};width:${pct(r.w)};height:${pct(r.h)}`;

  /** A divider's split, its extent in px and its children's minimums along it. */
  const measure = (d: Divider) => {
    const split = nodeOf(layout.root, d.split);
    if (split?.kind !== 'split') return null;
    const row = d.dir === 'row';
    const extent = row ? d.box.w * width : d.box.h * height;
    return {
      split,
      extent,
      from: shownShares(split, extent),
      mins: split.children.map((c) => minSize(c, row ? 'width' : 'height')),
    };
  };

  const down = (e: PointerEvent, d: Divider): void => {
    if (e.button !== 0) return;
    const m = measure(d);
    if (!m) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragging = {
      divider: d,
      start: d.dir === 'row' ? e.clientX : e.clientY,
      from: m.from,
      extent: m.extent,
      mins: m.mins,
    };
    live = { split: d.split, sizes: m.from };
  };
  const move = (e: PointerEvent): void => {
    const g = dragging;
    if (!g) return;
    const at = g.divider.dir === 'row' ? e.clientX : e.clientY;
    live = {
      split: g.divider.split,
      sizes: movedSizes(g.from, g.divider.index, at - g.start, g.extent, g.mins),
    };
  };
  const endDrag = (keep: boolean): void => {
    const g = dragging;
    const l = live;
    dragging = null;
    live = null;
    if (keep && g && l) layout.resize(l.split, l.sizes);
  };
  const up = (e: PointerEvent): void => {
    if (!dragging) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    endDrag(true);
  };

  const key = (e: KeyboardEvent, d: Divider): void => {
    const m = measure(d);
    if (!m) return;
    const step = e.shiftKey ? KEY_STEP_PX * 4 : KEY_STEP_PX;
    const [less, more] = d.dir === 'row' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    let dx: number;
    if (e.key === less) dx = -step;
    else if (e.key === more) dx = step;
    else if (e.key === 'Home') dx = -1e6;
    else if (e.key === 'End') dx = 1e6;
    else return;
    e.preventDefault();
    layout.resize(d.split, movedSizes(m.from, d.index, dx, m.extent, m.mins));
  };

  /** How far a divider can go across its split (0–1). */
  const range = (d: Divider): { min: number; max: number } => {
    const m = measure(d);
    if (!m) return { min: 0, max: 1 };
    const shares = live?.split === d.split ? live.sizes : m.from;
    const before = shares.slice(0, d.index - 1).reduce((s, x) => s + x, 0);
    const pair = shares[d.index - 1]! + shares[d.index]!;
    const lo = m.extent > 0 ? Math.min(m.mins[d.index - 1]! / m.extent, pair / 2) : 0;
    const hi = m.extent > 0 ? Math.min(m.mins[d.index]! / m.extent, pair / 2) : 0;
    return { min: before + lo, max: before + pair - hi };
  };
  const percent = (x: number): number => Math.round(x * 100);
  const hint = (d: Divider): string =>
    `${formatCombos(shortcut(d.dir === 'row' ? 'resize-arrows' : 'resize-arrows-vertical').combos).join(' / ')} to resize (Shift for bigger steps), ${formatCombos(shortcut('resize-ends').combos).join(' / ')} for limits, ${formatCombos(shortcut('split-equal').combos).join(' or ')} to make them equal`;
  const ownerOf = (d: Divider): string => {
    const split = nodeOf(root, d.split);
    const before = split?.kind === 'split' ? split.children[d.index - 1] : undefined;
    return before ? `layout-${uid}-${before.id}` : '';
  };
  const uid = $props.id();
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if !fits}
    <p role="status" class="bg-muted/40 text-muted-foreground shrink-0 border-b px-3 py-1 text-xs">
      Not enough room for every group: showing the focused one. Widen the window or hide a column.
    </p>
  {/if}
  <div bind:this={box} data-layout class="relative isolate min-h-0 min-w-0 flex-1 overflow-hidden">
    {#each groups as g (g.id)}
      {@const hidden = !fits && g.id !== layout.focused}
      {@const r = fits ? placement.groups.get(g.id) : { x: 0, y: 0, w: 1, h: 1 }}
      <div
        id="layout-{uid}-{g.id}"
        aria-flowto={fits && next.get(g.id) ? `layout-${uid}-${next.get(g.id)}` : undefined}
        class="absolute flex min-h-0 min-w-0 flex-col"
        style={r ? rectStyle(r) : undefined}
        {hidden}
      >
        {@render group(g, { hidden })}
      </div>
    {/each}
    {#if fits}
      {#each placement.dividers as d (`${d.split}:${d.index}`)}
        {@const row = d.dir === 'row'}
        {@const r = range(d)}
        {@const active = live?.split === d.split && dragging?.divider.index === d.index}
        <!-- A focusable separator is the WAI-ARIA window-splitter pattern. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div
          role="separator"
          aria-orientation={row ? 'vertical' : 'horizontal'}
          aria-label={label}
          aria-controls={ownerOf(d)}
          title="{label} · {hint(d)}"
          aria-valuenow={percent(d.at)}
          aria-valuemin={percent(r.min)}
          aria-valuemax={percent(r.max)}
          tabindex="0"
          data-divider={d.dir}
          class="group absolute z-30 touch-none outline-none select-none {row
            ? '-ml-[3px] w-[7px] cursor-col-resize'
            : '-mt-[3px] h-[7px] cursor-row-resize'}"
          style={row
            ? `left:${pct(d.span.x)};top:${pct(d.span.y)};height:${pct(d.span.h)}`
            : `left:${pct(d.span.x)};top:${pct(d.span.y)};width:${pct(d.span.w)}`}
          onpointerdown={(e) => down(e, d)}
          onpointermove={move}
          onpointerup={up}
          onpointercancel={up}
          onlostpointercapture={() => endDrag(true)}
          ondblclick={() => layout.equalise(d.split)}
          onkeydown={(e) => key(e, d)}
        >
          <div
            class="bg-border group-hover:bg-ring group-focus-visible:bg-ring transition-colors {row
              ? 'mx-auto h-full w-px'
              : 'my-auto h-px w-full translate-y-[3px]'} {active ? 'bg-ring' : ''}"
          ></div>
        </div>
      {/each}
    {/if}
  </div>
</div>

{#if drag?.source}
  <!-- The dragged tab, following the pointer (moved by `drag.ghost`, never laid out again). -->
  <div
    use:drag.ghost
    data-drag-ghost
    aria-hidden="true"
    class="bg-popover text-popover-foreground pointer-events-none fixed top-0 left-0 z-50 flex max-w-56 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs opacity-90 shadow-lg"
  >
    <span class="min-w-0 truncate">{drag.source.label}</span>
  </div>
{/if}
