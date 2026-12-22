/**
 * Dragging one of several things to another place among them (the bottom bar's
 * items, on the bar and in Settings). Pointer events, not the browser's own
 * drag and drop, which Tauri's file drop takes over in the app's window; and
 * every way such a drag can end, as for the tabs (`TabDrag`).
 *
 * A press (`press`) that moves more than `ITEM_DRAG_PX` picks the thing up: its
 * name follows the pointer (`ghost`), and it moves along itself, from place to
 * place, as the pointer goes (`DragHandlers`). Let go, it stays there. Esc, a
 * cancelled pointer, a lost capture or a window that loses the focus puts it
 * back. A drag never clicks what it began on.
 *
 * The pointer is captured by an element around the things (the holder): moving
 * one in the page would end a capture of its own.
 */

/** Movement (px) past which a press is a drag rather than a click. */
export const ITEM_DRAG_PX = 5;

export type DragHandlers<Id, Place> = {
  /** Where it goes for a pointer there; null: it is there already, or stays where it is. */
  at: (x: number, y: number, item: Id) => Place | null;
  /** It is over another place now. */
  move: (item: Id, to: Place) => void;
  /** Let go: it stays where it was moved to. */
  drop: () => void;
  /** Called off: it goes back to where it was. */
  putBack: () => void;
};

type Press<Id> = {
  item: Id;
  pointerId: number;
  holder: HTMLElement;
  from: { x: number; y: number };
  /** Where the pointer is now. */
  now: { x: number; y: number };
  /** Its listeners go together. */
  listeners: AbortController;
};

const swallow = (e: Event): void => {
  e.preventDefault();
  e.stopImmediatePropagation();
};

export class ItemDrag<Id extends string, Place> {
  /** What is being dragged; null: nothing. */
  item = $state.raw<Id | null>(null);

  private pressed: Press<Id> | null = null;
  private frame = 0;
  private ghostEl: HTMLElement | null = null;
  private ghostWidth = 0;

  constructor(private readonly handlers: DragHandlers<Id, Place>) {}

  /** A press on `item` (its `pointerdown`): a drag once it moves far enough. */
  press = (e: PointerEvent, item: Id, holder: HTMLElement): void => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    this.cancel();
    // A new press: the click of an earlier drag's release has come and gone.
    window.removeEventListener('click', swallow, true);
    const listeners = new AbortController();
    const at = { x: e.clientX, y: e.clientY };
    this.pressed = { item, pointerId: e.pointerId, holder, from: at, now: at, listeners };
    const o = { capture: true, signal: listeners.signal };
    window.addEventListener('pointermove', this.onMove, o);
    window.addEventListener('pointerup', this.onUp, o);
    window.addEventListener('pointercancel', this.onCancel, o);
    // An image's own drag would cancel the pointer.
    window.addEventListener('dragstart', swallow, o);
  };

  /** What follows the pointer (a Svelte action). */
  ghost = (node: HTMLElement): { destroy: () => void } => {
    this.ghostEl = node;
    // Measured once: reading it each frame would lay out a streaming chat again.
    this.ghostWidth = node.offsetWidth;
    this.moveGhost();
    return {
      destroy: () => {
        if (this.ghostEl === node) this.ghostEl = null;
      },
    };
  };

  /** Ends a drag (or a press) and puts the thing back. */
  cancel = (): void => this.end(false);

  private onMove = (e: PointerEvent): void => {
    const p = this.pressed;
    if (!p || e.pointerId !== p.pointerId) return;
    // Let go, and the page never heard of it (the screen was locked): it never got to a place.
    if ((e.buttons & 1) === 0) return this.end(false);
    p.now = { x: e.clientX, y: e.clientY };
    if (this.item === null) {
      if (Math.hypot(p.now.x - p.from.x, p.now.y - p.from.y) <= ITEM_DRAG_PX) return;
      this.begin(p);
    }
    e.preventDefault();
    this.frame ||= requestAnimationFrame(this.step);
  };

  private onUp = (e: PointerEvent): void => {
    const p = this.pressed;
    if (!p || e.pointerId !== p.pointerId) return;
    p.now = { x: e.clientX, y: e.clientY };
    this.end(true);
  };

  private onCancel = (e: Event): void => {
    if (e instanceof PointerEvent && e.pointerId !== this.pressed?.pointerId) return;
    this.end(false);
  };

  /** Esc ends the drag and goes no further: elsewhere it stops a turn or closes a dialog. */
  private onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    swallow(e);
    this.end(false);
  };

  private begin = (p: Press<Id>): void => {
    try {
      p.holder.setPointerCapture(p.pointerId);
    } catch {
      // The pointer is already gone: its up or cancel ends the drag.
    }
    const o = { capture: true, signal: p.listeners.signal };
    document.addEventListener('lostpointercapture', this.onCancel, o);
    window.addEventListener('keydown', this.onKey, o);
    // No menu over a drag.
    window.addEventListener('contextmenu', swallow, o);
    // Not `capture`: only the window's own, not one of an element that loses the focus.
    window.addEventListener('blur', this.onCancel, { signal: p.listeners.signal });
    document.documentElement.dataset.itemDragging = '';
    this.item = p.item;
  };

  /** Once per frame: places are read from the page, which the last move changed. */
  private step = (): void => {
    this.frame = 0;
    this.moveGhost();
    this.moveItem();
  };

  private moveItem = (): void => {
    const p = this.pressed;
    if (!p) return;
    const to = this.handlers.at(p.now.x, p.now.y, p.item);
    if (to !== null) this.handlers.move(p.item, to);
  };

  private moveGhost = (): void => {
    const p = this.pressed;
    if (!this.ghostEl || !p) return;
    // Right of the pointer, or left of it near the window's right edge.
    const right = p.now.x + 12;
    const x =
      right + this.ghostWidth > window.innerWidth - 4 ? p.now.x - 12 - this.ghostWidth : right;
    this.ghostEl.style.transform = `translate3d(${x}px, ${p.now.y + 10}px, 0)`;
  };

  private end = (drop: boolean): void => {
    const p = this.pressed;
    if (!p) return;
    p.listeners.abort();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.item === null) {
      this.pressed = null;
      return;
    }
    try {
      if (p.holder.hasPointerCapture(p.pointerId)) p.holder.releasePointerCapture(p.pointerId);
    } catch {
      // Gone with the pointer.
    }
    delete document.documentElement.dataset.itemDragging;
    // The click a drag's release makes lands nowhere.
    window.addEventListener('click', swallow, true);
    setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    // Where it is let go counts, not where the last frame saw it.
    if (drop) this.moveItem();
    this.pressed = null;
    this.item = null;
    if (drop) this.handlers.drop();
    else this.handlers.putBack();
  };
}
