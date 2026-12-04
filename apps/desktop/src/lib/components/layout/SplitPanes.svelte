<script lang="ts" module>
  /** No pane gets narrower than this, by dragging, by keys or when the row shrinks. */
  export const PANE_MIN_PX = 280;
  /** What one divider takes from the row: its 1 px line (the grab area overlaps the panes). */
  const DIVIDER_PX = 1;
  /** One arrow key press, in px (Shift: four times that), as for the columns. */
  const KEY_STEP_PX = 16;

  /** `sizes` as `count` fractions summing to 1; anything else gives equal panes. */
  export const paneShares = (sizes: readonly number[], count: number): number[] => {
    const ok = sizes.length === count && sizes.every((x) => Number.isFinite(x) && x > 0);
    if (!ok) return Array.from({ length: count }, () => 1 / count);
    const sum = sizes.reduce((s, x) => s + x, 0);
    return sizes.map((x) => x / sum);
  };

  /**
   * `shares` with every pane at least `PANE_MIN_PX` of `px`: what the narrow
   * ones lack comes from the others, in proportion to what they have above the
   * minimum. Unchanged when `px` is unknown (0) or can't hold every minimum.
   */
  export const atLeastMin = (shares: readonly number[], px: number): number[] => {
    const min = px > 0 ? PANE_MIN_PX / px : 0;
    if (min === 0 || min * shares.length > 1) return [...shares];
    const lack = shares.reduce((s, x) => s + Math.max(0, min - x), 0);
    if (lack === 0) return [...shares];
    const spare = shares.reduce((s, x) => s + Math.max(0, x - min), 0);
    return shares.map((x) => (x <= min ? min : x - (lack * (x - min)) / spare));
  };
</script>

<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { formatCombos, shortcut } from '#lib/shortcuts.js';

  /**
   * Two or three panes side by side with draggable dividers between them
   * (files-in-chat spec, "Side by side"): used for whole chats in the main
   * pane and for a chat's own tabs. `sizes` are each pane's share of the width
   * (fractions summing to 1); a divider moves its two neighbours only, and no
   * pane is ever narrower than `PANE_MIN_PX` (a smaller stored share shows at
   * the minimum). Dragging (pointer capture) shows the new sizes at once and
   * reports them on release (or when the capture is lost); the arrow keys, Home
   * and End report each step; a double-click makes every pane equal. A divider
   * is a focusable `separator` whose value is where it stands across the row,
   * in percent; it controls the pane before it.
   *
   * `keys` (one per pane) keep each pane's content when another pane goes; a
   * drag going on then ends, unreported. A row too narrow for every pane at its
   * minimum shows only the `focused` pane, and says why; the others stay
   * mounted, hidden, and come back once there is room. `onFits` hears which.
   */
  let {
    count,
    sizes,
    onSizes,
    pane,
    label = 'Resize panes',
    keys,
    focused = 0,
    onFits,
  }: {
    count: 2 | 3;
    sizes: number[];
    onSizes: (sizes: number[]) => void;
    pane: Snippet<[number]>;
    label?: string;
    keys?: readonly string[];
    focused?: number;
    onFits?: (fits: boolean) => void;
  } = $props();

  const uid = $props.id();
  let box = $state<HTMLElement | null>(null);
  /** The row's width as last observed (0 until then: everything is shown). */
  let width = $state(0);
  /** The sizes while a divider is being dragged; reported on release. */
  let live = $state<number[] | null>(null);
  let drag: { divider: number; x: number; from: number[] } | null = null;
  /** The divider being dragged (drawn highlighted). */
  let dragging = $state<number | null>(null);

  const ids = $derived(
    keys && keys.length === count ? [...keys] : Array.from({ length: count }, (_, i) => `${i}`),
  );
  /** The panes as a whole: a change (one gone, one replaced) ends a drag. */
  const panesKey = $derived(ids.join('\n'));
  /** The width the panes share, as last observed (0: unknown). */
  const panesPx = $derived(width > 0 ? Math.max(0, width - (count - 1) * DIVIDER_PX) : 0);
  const shares = $derived(live ?? atLeastMin(paneShares(sizes, count), panesPx));
  const fits = $derived(width === 0 || panesPx >= count * PANE_MIN_PX);
  const alone = $derived(Math.min(Math.max(0, focused), count - 1));
  const paneId = (id: string): string => `${uid}-pane-${id}`;

  $effect(() => {
    if (!box) return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined) width = w;
    });
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    const f = fits;
    untrack(() => onFits?.(f));
  });

  $effect(() => {
    void panesKey;
    void count;
    untrack(() => endDrag(false));
  });

  /** The width the panes share now, in px (0 when it can't be measured). */
  const measuredPx = (): number => {
    const w = box?.getBoundingClientRect().width ?? 0;
    return w > 0 ? Math.max(0, w - (count - 1) * DIVIDER_PX) : panesPx;
  };

  /**
   * `from` with divider `d` (between panes d-1 and d) moved by `dx` px: the
   * two panes beside it trade width, each keeping at least the minimum.
   */
  const moved = (from: number[], d: number, dx: number): number[] => {
    const px = measuredPx();
    const a = from[d - 1]!;
    const b = from[d]!;
    const pair = a + b;
    // Unmeasured (no layout): a step is a twentieth, with no minimum.
    const min = px > 0 ? Math.min(PANE_MIN_PX / px, pair / 2) : 0;
    const step = px > 0 ? dx / px : Math.sign(dx) * 0.05;
    const left = Math.min(pair - min, Math.max(min, a + step));
    return from.map((x, i) => (i === d - 1 ? left : i === d ? pair - left : x));
  };

  const report = (next: number[]): void => {
    if (next.length !== count) return;
    if (next.some((x, i) => Math.abs(x - shares[i]!) > 1e-9)) onSizes(next);
  };

  /** Ends a drag; `keep` reports where it got to. */
  const endDrag = (keep: boolean): void => {
    if (!drag) return;
    const next = live;
    drag = null;
    dragging = null;
    live = null;
    if (keep && next) report(next);
  };

  const down = (e: PointerEvent, d: number): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { divider: d, x: e.clientX, from: [...shares] };
    dragging = d;
  };
  const move = (e: PointerEvent): void => {
    if (drag) live = moved(drag.from, drag.divider, e.clientX - drag.x);
  };
  const up = (e: PointerEvent): void => {
    if (!drag) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    endDrag(true);
  };

  const key = (e: KeyboardEvent, d: number): void => {
    const step = e.shiftKey ? KEY_STEP_PX * 4 : KEY_STEP_PX;
    const big = 1e6;
    let dx: number;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'Home') dx = -big;
    else if (e.key === 'End') dx = big;
    else return;
    e.preventDefault();
    report(moved(shares, d, dx));
  };

  const equalise = (): void => onSizes(paneShares([], count));

  /** Where divider `d` stands across the row (0–1), and how far it can go. */
  const at = (d: number): number => shares.slice(0, d).reduce((s, x) => s + x, 0);
  const range = (d: number): { min: number; max: number } => {
    const before = at(d - 1);
    const pair = shares[d - 1]! + shares[d]!;
    const min = Math.min(panesPx > 0 ? PANE_MIN_PX / panesPx : 0, pair / 2);
    return { min: before + min, max: before + pair - min };
  };
  const pct = (x: number): number => Math.round(x * 100);
  const dividerLabel = (d: number): string => (count === 2 ? label : `${label} ${d} and ${d + 1}`);
  const hint = `${formatCombos(shortcut('resize-arrows').combos).join(' / ')} to resize (Shift for bigger steps), ${formatCombos(shortcut('resize-ends').combos).join(' / ')} for limits, ${formatCombos(shortcut('split-equal').combos).join(' or ')} to make them equal`;
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if !fits}
    <p role="status" class="bg-muted/40 text-muted-foreground shrink-0 border-b px-3 py-1 text-xs">
      Too narrow for side by side. Widen the window or hide a column.
    </p>
  {/if}
  <div bind:this={box} data-split class="flex min-h-0 min-w-0 flex-1">
    {#each ids as id, i (id)}
      {#if i > 0}
        {@const r = range(i)}
        <!-- A focusable separator is the WAI-ARIA window-splitter pattern. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={dividerLabel(i)}
          aria-controls={paneId(ids[i - 1]!)}
          title="{dividerLabel(i)} · {hint}"
          aria-valuenow={pct(at(i))}
          aria-valuemin={pct(r.min)}
          aria-valuemax={pct(r.max)}
          tabindex="0"
          hidden={!fits}
          class="group relative z-10 -mx-[3px] w-[7px] shrink-0 cursor-col-resize touch-none outline-none select-none"
          onpointerdown={(e) => down(e, i)}
          onpointermove={move}
          onpointerup={up}
          onpointercancel={up}
          onlostpointercapture={() => endDrag(true)}
          ondblclick={equalise}
          onkeydown={(e) => key(e, i)}
        >
          <div
            class="bg-border group-hover:bg-ring group-focus-visible:bg-ring mx-auto h-full w-px transition-colors {dragging ===
            i
              ? 'bg-ring'
              : ''}"
          ></div>
        </div>
      {/if}
      <div
        id={paneId(id)}
        data-pane={i}
        hidden={!fits && i !== alone}
        class="flex min-h-0 min-w-0 flex-col"
        style:flex-grow={fits ? shares[i] : 1}
        style:flex-shrink="1"
        style:flex-basis="0px"
        style:min-width={fits ? `${PANE_MIN_PX}px` : undefined}
      >
        {@render pane(i)}
      </div>
    {/each}
  </div>
</div>
