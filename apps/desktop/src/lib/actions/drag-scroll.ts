/**
 * A horizontal strip (the tabs, the running agents) that scrolls without a
 * scrollbar: press and drag with the mouse, or turn the mouse wheel. A drag of
 * more than a few pixels does not click the item it started on; a plain click
 * still does. Touch and pen keep the browser's own scrolling. An item that
 * takes the keyboard focus is scrolled into view. `data-scroll-start` and
 * `data-scroll-end` mark the sides with more to scroll (the `scroll-fade`
 * class fades them).
 */

/** Movement (px) past which a press is a drag rather than a click. */
const THRESHOLD = 5;
/** One wheel "line" in pixels, for wheels that count lines. */
const LINE = 16;

export const dragScroll = (node: HTMLElement): { destroy: () => void } => {
  let press: { id: number; x: number; left: number } | null = null;
  let dragging = false;
  /** The click that ends a drag lands here and is dropped. */
  let swallow = false;

  const edges = (): void => {
    const start = node.scrollLeft > 1;
    const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
    if (start) node.dataset.scrollStart = '';
    else delete node.dataset.scrollStart;
    if (end) node.dataset.scrollEnd = '';
    else delete node.dataset.scrollEnd;
  };

  /** Ends a press: released, cancelled, its capture lost, or released where the strip can't hear it. */
  const reset = (): void => {
    delete node.dataset.dragging;
    press = null;
    dragging = false;
  };

  const onDown = (e: PointerEvent): void => {
    swallow = false;
    delete node.dataset.dragging;
    if (e.button !== 0 || (e.pointerType !== 'mouse' && e.pointerType !== '')) return;
    press = { id: e.pointerId, x: e.clientX, left: node.scrollLeft };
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
    }
    e.preventDefault();
    node.scrollLeft = press.left - dx;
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
    destroy: () => {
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
