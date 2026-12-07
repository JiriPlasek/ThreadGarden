<script lang="ts" generics="R extends { key: string; itemIds: readonly string[] }">
  import type { Snippet } from 'svelte';
  import { onDestroy, untrack } from 'svelte';
  import type { TurnScroll } from '#lib/state/chats.svelte.js';
  import { captureAnchor, computeOffsets, restoreAnchor, visibleRange } from './virtual';

  /**
   * One turn's replies in Turns: a box of at most 20rem that scrolls on its
   * own, as a small virtual list (a turn can hold hundreds of replies). Like
   * the message list it follows its newest reply while it is at its bottom;
   * scrolling up inside it stops that, scrolling back down resumes it.
   * Otherwise the reply at its top stays put when replies above it are measured
   * or an older page adds earlier ones. `memory` (the list's, per turn) keeps
   * both across tab switches and while the turn is scrolled out of the list.
   * `reveal` scrolls a reply to the box's top and highlights it.
   */
  let {
    rows,
    item,
    label,
    memory,
    heights,
    estimate,
    reveal = null,
    overscan = 4,
  }: {
    rows: readonly R[];
    item: Snippet<[R]>;
    /** The box's accessible name: which turn it is. */
    label: string;
    memory: TurnScroll;
    /** Measured heights, shared with the list (keys prefixed `in:`). */
    heights: Map<string, number>;
    estimate: (row: R) => number;
    /** The reply to bring into view; a new `seq` asks again. */
    reveal?: { key: string; seq: number } | null;
    overscan?: number;
  } = $props();

  /** Within this distance of its bottom the box follows new output. */
  const STICK_PX = 8;
  /** The box's height cap before it is measured (20rem at the default size). */
  const CAP_PX = 320;

  const heightKey = (key: string): string => `in:${key}`;

  let viewport = $state<HTMLDivElement | null>(null);
  let content = $state<HTMLDivElement | null>(null);
  let measured = $state(0);
  /** Bumped whenever `heights` changes for these rows (the map itself is not reactive). */
  let version = $state(0);

  /**
   * A reply is anchored by its first item id, which stays when a run of
   * unrecognised items grows (its row key is its first item's); found by any
   * of its ids, or its key.
   */
  const anchorKeys = $derived(rows.map((r) => r.itemIds[0] ?? r.key));
  const indexOf = $derived.by(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => {
      m.set(r.key, i);
      for (const id of r.itemIds) m.set(id, i);
    });
    return m;
  });
  const offsets = $derived.by(() => {
    void version;
    return computeOffsets(
      rows.length,
      (i) => heights.get(heightKey(rows[i]!.key)) ?? estimate(rows[i]!),
    );
  });
  const total = $derived(offsets[rows.length] ?? 0);
  /**
   * Where the box opens: where it was left (its bottom while following). Drawn
   * there at once, not at its top first and then again where it belongs.
   */
  let scrollTop = $state(
    untrack(() => {
      if (memory.stick) return Math.max(0, total - CAP_PX);
      const y = memory.anchor
        ? restoreAnchor(memory.anchor, (k) => indexOf.get(k) ?? -1, offsets)
        : null;
      return Math.max(0, y ?? 0);
    }),
  );
  const height = $derived(measured || Math.min(total, CAP_PX));
  const range = $derived(visibleRange(offsets, scrollTop, height, overscan));
  const windowed = $derived(rows.slice(range[0], range[1]));

  // ---- scrolling ----

  /** The scrollTop we set last: its scroll event is ours, not the user's. */
  let expected = -1;
  let revealed = 0;
  /** The box has been put in place once: from then on a scroll we did not make is the user's. */
  let placed = false;

  const setScroll = (y: number): void => {
    if (!viewport) return;
    const top = Math.max(0, Math.round(y));
    if (Math.abs(viewport.scrollTop - top) >= 1) viewport.scrollTop = top;
    // The browser clamps to what there is: what it kept is where the box is.
    expected = viewport.scrollTop;
    scrollTop = expected;
  };

  /** At (or within STICK_PX of) the box's bottom, as drawn now. */
  const atBottom = (): boolean =>
    !viewport || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= STICK_PX;

  const remember = (): void => {
    memory.anchor = captureAnchor(anchorKeys, offsets, scrollTop);
  };

  /** The user moved the box: follow new output only from its bottom. */
  const userScrolled = (top: number): void => {
    scrollTop = top;
    memory.stick = atBottom();
    remember();
  };

  /** The box is not laid out (its chat is behind a file tab, say): it reads all zeros. */
  let hidden = false;

  /** Puts the box back where it belongs after replies or heights changed. */
  const reposition = (): void => {
    if (!viewport) return;
    // Hidden, its zeros are neither a scroll of the user's nor its bottom: leave
    // its memory alone, and once shown, put it back from that memory.
    if (viewport.clientHeight === 0) {
      hidden = true;
      return;
    }
    if (hidden) {
      hidden = false;
      placed = false;
    }
    // A scroll the browser has not reported yet is the user's: keep it.
    const now = viewport.scrollTop;
    if (placed && Math.abs(now - scrollTop) >= 1 && Math.abs(now - expected) >= 1)
      userScrolled(now);
    placed = true;
    const target = reveal && reveal.seq !== revealed ? indexOf.get(reveal.key) : undefined;
    if (target !== undefined) {
      revealed = reveal!.seq;
      memory.stick = false;
      setScroll(offsets[target] ?? 0);
      remember();
    } else if (memory.stick) {
      setScroll(viewport.scrollHeight);
    } else if (memory.anchor) {
      const y = restoreAnchor(memory.anchor, (k) => indexOf.get(k) ?? -1, offsets);
      if (y === null) remember();
      else setScroll(y);
    } else {
      remember();
    }
  };

  const onscroll = (): void => {
    if (!viewport || viewport.clientHeight === 0) return;
    const top = viewport.scrollTop;
    if (Math.abs(top - expected) < 1) return;
    expected = -1;
    userScrolled(top);
  };

  const onwheel = (e: WheelEvent): void => {
    // Scrolling up while a reply streams in must win over following it.
    if (e.deltaY < 0 && memory.stick && viewport && viewport.scrollTop > 0) {
      memory.stick = false;
      remember();
    }
  };

  // ---- measuring ----

  const setHeight = (key: string, h: number): boolean => {
    const k = heightKey(key);
    if (!(h > 0) || Math.abs((heights.get(k) ?? -1) - h) < 0.5) return false;
    heights.set(k, h);
    return true;
  };

  const measureWindow = (): boolean => {
    if (!content) return false;
    let changed = false;
    for (const el of content.children) {
      const key = (el as HTMLElement).dataset.conciseItem;
      if (key !== undefined) changed = setHeight(key, el.getBoundingClientRect().height) || changed;
    }
    return changed;
  };

  // Growth after render (streamed text, images) comes from a ResizeObserver,
  // applied on the next frame, as in the message list.
  const pending = new Map<string, number>();
  let frame = 0;
  const nextFrame = (cb: () => void): number =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(cb)
      : (setTimeout(cb, 16) as unknown as number);

  const applyPending = (): void => {
    frame = 0;
    let changed = false;
    for (const [key, h] of pending) changed = setHeight(key, h) || changed;
    pending.clear();
    if (changed) version++;
  };

  const observer =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          for (const e of entries) {
            const el = e.target as HTMLElement;
            const key = el.dataset.conciseItem;
            if (key === undefined) continue;
            pending.set(key, e.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height);
          }
          if (pending.size > 0 && !frame) frame = nextFrame(applyPending);
        })
      : null;

  const observe = (el: HTMLElement) => {
    observer?.observe(el);
    return () => observer?.unobserve(el);
  };

  onDestroy(() => {
    observer?.disconnect();
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  });

  // After every render of a new window, reply set or height, and on a reveal:
  // measure what is drawn, then put the box where it belongs. Before paint.
  $effect(() => {
    void offsets;
    void height;
    void range;
    void viewport;
    void reveal;
    untrack(() => {
      if (measureWindow()) {
        version++;
        return;
      }
      reposition();
    });
  });
</script>

<!-- The box must be focusable so keyboard users can scroll a long turn. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
  bind:this={viewport}
  bind:clientHeight={measured}
  data-turn-scroll
  role="region"
  aria-label={label}
  tabindex="0"
  class="max-h-80 overflow-x-hidden overflow-y-auto [overflow-anchor:none] focus-visible:outline focus-visible:outline-ring"
  {onscroll}
  {onwheel}
>
  <div class="relative" style:height="{total}px">
    <div
      bind:this={content}
      class="absolute inset-x-0 top-0"
      style:transform="translateY({offsets[range[0]] ?? 0}px)"
    >
      {#each windowed as row, i (row.key)}
        <div
          data-concise-item={row.key}
          data-top={offsets[range[0] + i]}
          data-flash={reveal?.key === row.key || undefined}
          class="rounded-md py-1 transition-colors duration-700 data-flash:bg-amber-500/10"
          {@attach observe}
        >
          {@render item(row)}
        </div>
      {/each}
    </div>
  </div>
</div>
