/**
 * A horizontal strip (the tabs, the running agents) that scrolls without a
 * scrollbar: press and drag with the mouse, or turn the mouse wheel. A drag of
 * more than a few pixels does not click the item it started on; a plain click
 * still does. Touch and pen keep the browser's own scrolling. An item that
 * takes the keyboard focus is scrolled into view. `data-scroll-start` and
 * `data-scroll-end` mark the sides with more to scroll (the `scroll-fade`
 * class fades them).
 *
 * With a `Reorder`, a drag that starts on an item (an element with a
 * `data-reorder-key`) moves that item instead, like a browser tab: it passes
 * a neighbour once the pointer crosses that neighbour's middle, and held near
 * a side of the strip it scrolls the strip. The moving item has `data-moving`.
 * Escape, or a cancelled pointer, ends the move where it is. A drag on the
 * space between items still scrolls.
 *
 * With `{ skip }` instead, a press on an element matching `skip` is left
 * alone (the tab rows: their tabs drag between editor groups, see `TabDrag`).
 */

/** Movement (px) past which a press is a drag rather than a click. */
const THRESHOLD = 5;
/** One wheel "line" in pixels, for wheels that count lines. */
const LINE = 16;
/** How near a side of the strip (px) a moving item scrolls it. */
const EDGE = 32;
/** The fastest that scrolling goes (px per frame), at the very side or past it. */
const EDGE_SPEED = 12;

export type Reorder = {
  /** The item `key` moved to just before the item `before` (null: to the end). */
  onMove: (key: string, before: string | null) => void;
  /** The move ended (released, Escape, cancelled): the order to keep is the one shown. */
  onDrop?: () => void;
};

/** Presses on what matches `skip` are someone else's. */
export type Skip = { skip: string };

type Press = {
  id: number;
  x: number;
  left: number;
  /** The movable item the press started on, when the strip moves items. */
  item: HTMLElement | null;
};

export const dragScroll = (
  node: HTMLElement,
  options?: Reorder | Skip,
): { update: (next?: Reorder | Skip) => void; destroy: () => void } => {
  let reorder = options && 'onMove' in options ? options : undefined;
  let skip = options && 'skip' in options ? options.skip : null;
  let press: Press | null = null;
  let dragging = false;
  /** The click that ends a drag lands here and is dropped. */
  let swallow = false;
  /** The pointer's last x while an item moves. */
  let pointerX = 0;
  let frame = 0;

  const edges = (): void => {
    const start = node.scrollLeft > 1;
    const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
    if (start) node.dataset.scrollStart = '';
    else delete node.dataset.scrollStart;
    if (end) node.dataset.scrollEnd = '';
    else delete node.dataset.scrollEnd;
  };

  const items = (): HTMLElement[] => [...node.querySelectorAll<HTMLElement>('[data-reorder-key]')];

  /** The item moving now, if any. */
  const moving = (): HTMLElement | null => (dragging && press?.item) || null;

  /** Puts the moving item before the first other item whose middle is right of the pointer. */
  const place = (): void => {
    const item = moving();
    const key = item?.dataset.reorderKey;
    if (!item || key === undefined || !reorder) return;
    const all = items();
    const next = all[all.indexOf(item) + 1] ?? null;
    const before =
      all.find((el) => {
        if (el === item) return false;
        const r = el.getBoundingClientRect();
        return pointerX < r.left + r.width / 2;
      }) ?? null;
    if (before === next) return;
    reorder.onMove(key, before?.dataset.reorderKey ?? null);
  };

  /** Scrolling (px) for the pointer's place this frame: near a side, faster nearer it. */
  const edgeStep = (): number => {
    const r = node.getBoundingClientRect();
    const depth =
      pointerX < r.left + EDGE
        ? -(r.left + EDGE - pointerX)
        : pointerX > r.right - EDGE
          ? pointerX - (r.right - EDGE)
          : 0;
    if (depth === 0) return 0;
    return Math.sign(depth) * Math.ceil(Math.min(1, Math.abs(depth) / EDGE) * EDGE_SPEED);
  };

  /** One frame of scrolling while the moving item is held near a side; again next frame while it stays. */
  const tick = (): void => {
    frame = 0;
    if (!moving()) return;
    const by = edgeStep();
    if (by === 0) return;
    const max = Math.max(0, node.scrollWidth - node.clientWidth);
    node.scrollLeft = Math.min(max, Math.max(0, node.scrollLeft + by));
    place();
    frame = requestAnimationFrame(tick);
  };

  const stopScrolling = (): void => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };

  /** Escape while an item moves ends the move where it is (and is not anyone else's). */
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !moving() || !press) return;
    e.preventDefault();
    e.stopPropagation();
    const id = press.id;
    swallow = true;
    reset();
    if (node.hasPointerCapture?.(id)) node.releasePointerCapture(id);
  };

  /** Ends a press: released, cancelled, its capture lost, or released where the strip can't hear it. */
  const reset = (): void => {
    const item = moving();
    delete node.dataset.dragging;
    press = null;
    dragging = false;
    if (!item) return;
    stopScrolling();
    delete item.dataset.moving;
    window.removeEventListener('keydown', onKey, true);
    reorder?.onDrop?.();
  };

  const onDown = (e: PointerEvent): void => {
    swallow = false;
    delete node.dataset.dragging;
    if (e.button !== 0 || (e.pointerType !== 'mouse' && e.pointerType !== '')) return;
    if (skip && e.target instanceof Element && e.target.closest(skip)) {
      press = null;
      return;
    }
    const item =
      reorder && e.target instanceof Element
        ? e.target.closest<HTMLElement>('[data-reorder-key]')
        : null;
    press = {
      id: e.pointerId,
      x: e.clientX,
      left: node.scrollLeft,
      item: item && node.contains(item) ? item : null,
    };
    dragging = false;
  };

  const onMove = (e: PointerEvent): void => {
    if (!press || e.pointerId !== press.id) return;
    // Released outside the strip without a drag (no capture): this is a hover now.
    if ((e.buttons & 1) === 0) return reset();
    const dx = e.clientX - press.x;
    if (!dragging) {
      if (Math.abs(dx) <= THRESHOLD) return;
      dragging = true;
      node.dataset.dragging = '';
      node.setPointerCapture?.(press.id);
      if (press.item) {
        press.item.dataset.moving = '';
        window.addEventListener('keydown', onKey, true);
      }
    }
    e.preventDefault();
    if (!press.item) {
      node.scrollLeft = press.left - dx;
      return;
    }
    pointerX = e.clientX;
    place();
    if (!frame && edgeStep() !== 0) frame = requestAnimationFrame(tick);
  };

  const onUp = (e: PointerEvent): void => {
    if (!press || e.pointerId !== press.id) return;
    const id = press.id;
    swallow = dragging;
    reset();
    if (node.hasPointerCapture?.(id)) node.releasePointerCapture(id);
  };

  const onCancel = (e: PointerEvent): void => {
    if (press && e.pointerId === press.id) reset();
  };

  const onClick = (e: MouseEvent): void => {
    if (!swallow) return;
    swallow = false;
    e.preventDefault();
    e.stopPropagation();
  };

  const onWheel = (e: WheelEvent): void => {
    if (node.scrollWidth <= node.clientWidth) return;
    if (e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    const by = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * LINE : e.deltaY;
    e.preventDefault();
    node.scrollLeft += by;
    edges();
  };

  /**
   * The browser would bring a focused item into view too; this keeps it to the
   * strip. Not for the focus a mouse press gives: that would move a drag's start.
   */
  const onFocus = (e: FocusEvent): void => {
    if (press) return;
    if (e.target instanceof HTMLElement && e.target !== node)
      e.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };

  /** No native drag of a link or image while a drag scrolls. */
  const onDragStart = (e: DragEvent): void => {
    if (press) e.preventDefault();
  };

  node.addEventListener('pointerdown', onDown);
  node.addEventListener('pointermove', onMove);
  node.addEventListener('pointerup', onUp);
  node.addEventListener('pointercancel', onCancel);
  node.addEventListener('lostpointercapture', onCancel);
  node.addEventListener('click', onClick, true);
  node.addEventListener('wheel', onWheel, { passive: false });
  node.addEventListener('focusin', onFocus);
  node.addEventListener('dragstart', onDragStart);
  node.addEventListener('scroll', edges, { passive: true });

  // The edges change with the strip's size and with its items (added, removed, renamed).
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(edges) : null;
  const watch = (): void => {
    if (!resize) return;
    resize.disconnect();
    resize.observe(node);
    for (const child of node.children) resize.observe(child);
  };
  const mutation =
    typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
          watch();
          edges();
        })
      : null;
  mutation?.observe(node, { childList: true });
  watch();
  edges();

  return {
    update: (next) => {
      reorder = next && 'onMove' in next ? next : undefined;
      skip = next && 'skip' in next ? next.skip : null;
    },
    destroy: () => {
      stopScrolling();
      const item = moving();
      if (item) delete item.dataset.moving;
      window.removeEventListener('keydown', onKey, true);
      node.removeEventListener('pointerdown', onDown);
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', onUp);
      node.removeEventListener('pointercancel', onCancel);
      node.removeEventListener('lostpointercapture', onCancel);
      node.removeEventListener('click', onClick, true);
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('focusin', onFocus);
      node.removeEventListener('dragstart', onDragStart);
      node.removeEventListener('scroll', edges);
      resize?.disconnect();
      mutation?.disconnect();
    },
  };
};
