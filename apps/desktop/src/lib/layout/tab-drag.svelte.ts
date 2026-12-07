/**
 * Dragging a tab between editor groups (editor groups spec §1), one
 * controller per tab level. Pointer events, not HTML5 drag and drop (which
 * WebView2 and WebKitGTK handle unreliably, and which Tauri's file drop
 * takes over), as the tab strips' own reorder does.
 *
 * A press on a tab (`press`) that moves past `DRAG_THRESHOLD_PX` starts a
 * drag: the pointer is captured, a ghost follows it (`ghost`), and the group
 * under it (`group` registers each) offers five zones: its edges (the outer
 * quarter: a new group on that side) and its middle (into that group), or,
 * over its tab row, a place between two tabs (held near the row's side, the
 * row scrolls). Releasing over one drops the
 * tab there (`DragHandlers.drop`); anywhere else, Esc, a cancelled pointer,
 * a lost capture, a window losing focus or the tab leaving the page cancels
 * it, changing nothing. Esc then goes no further (it never stops a turn).
 *
 * Positions are read once per frame, and the target changes (reactively)
 * only when it is a different one: the ghost moves by its transform alone,
 * so a chat streaming meanwhile isn't laid out again by the drag.
 */
import type { Edge } from '../state/layout.svelte';

/** Movement (px) past which a press on a tab is a drag. */
export const DRAG_THRESHOLD_PX = 4;
/** The share of a group's side that is its edge zone. */
export const EDGE_ZONE = 0.25;
/** How near a tab row's side (px) a dragged tab scrolls it. */
const SCROLL_EDGE_PX = 40;
/** The most a row scrolls in a frame (px), right at its side. */
const SCROLL_STEP_PX = 14;

export type Zone = Edge | 'middle';
export type DropTarget =
  | { kind: 'zone'; group: string; zone: Zone }
  /** Between two tabs of a row: `index` among its tabs but the dragged one; `x` the mark, in px from the row's left. */
  | { kind: 'tabs'; group: string; index: number; x: number };

export type DragHandlers = {
  /** Whether tab `id` may split off onto `edge` of `group` (see `LayoutState.canSplit`). */
  canSplit: (id: string, group: string, edge: Edge) => boolean;
  drop: (id: string, target: DropTarget) => void;
};

export type DragTab = { id: string; group: string; label: string };

type Press = DragTab & { pointerId: number; x: number; y: number; el: HTMLElement };

const sameTarget = (a: DropTarget | null, b: DropTarget | null): boolean => {
  if (a === null || b === null) return a === b;
  if (a.kind === 'zone' && b.kind === 'zone') return a.group === b.group && a.zone === b.zone;
  if (a.kind === 'tabs' && b.kind === 'tabs')
    return a.group === b.group && a.index === b.index && a.x === b.x;
  return false;
};

/** The zone of a point in a group's content (fractions across it). */
export const zoneAt = (rx: number, ry: number): Zone => {
  const edges: [Edge, number][] = [
    ['left', rx],
    ['right', 1 - rx],
    ['top', ry],
    ['bottom', 1 - ry],
  ];
  const [edge, d] = edges.reduce((m, e) => (e[1] < m[1] ? e : m));
  return d < EDGE_ZONE ? edge : 'middle';
};

const inside = (r: DOMRect, x: number, y: number): boolean =>
  r.width > 0 && r.height > 0 && x >= r.left && x < r.right && y >= r.top && y < r.bottom;

export class TabDrag {
  /** The tab being dragged (past the threshold); null otherwise. */
  source = $state.raw<DragTab | null>(null);
  /** Where it would go if released now; null: nowhere (released, it changes nothing). */
  target = $state.raw<DropTarget | null>(null);

  private readonly groups = new Map<string, HTMLElement>();
  private press_: Press | null = null;
  private dragging = false;
  private pointer = { x: 0, y: 0 };
  private frame = 0;
  private ghostEl: HTMLElement | null = null;
  private ghostWidth = 0;

  constructor(private readonly handlers: DragHandlers) {}

  /** A group's element, as a drop target (a Svelte action). */
  group = (
    node: HTMLElement,
    id: string,
  ): { update: (id: string) => void; destroy: () => void } => {
    let current = id;
    this.groups.set(current, node);
    return {
      update: (next) => {
        if (this.groups.get(current) === node) this.groups.delete(current);
        current = next;
        this.groups.set(current, node);
      },
      destroy: () => {
        if (this.groups.get(current) === node) this.groups.delete(current);
      },
    };
  };

  /** The ghost element that follows the pointer (a Svelte action). */
  ghost = (node: HTMLElement): { destroy: () => void } => {
    this.ghostEl = node;
    // Measured once: reading it each frame would lay a streaming chat out again.
    this.ghostWidth = node.offsetWidth;
    this.moveGhost();
    return {
      destroy: () => {
        if (this.ghostEl === node) this.ghostEl = null;
      },
    };
  };

  /** A press on a tab (its `pointerdown`): a drag once it moves far enough. */
  press = (e: PointerEvent, tab: DragTab): void => {
    if (
      e.button !== 0 ||
      (e.pointerType !== 'mouse' && e.pointerType !== 'pen' && e.pointerType !== '')
    )
      return;
    if (this.press_) this.end(false);
    // A new press: the click of an earlier drag's release has come and gone.
    window.removeEventListener('click', this.onClick, true);
    const el = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    if (!el) return;
    this.press_ = { ...tab, pointerId: e.pointerId, x: e.clientX, y: e.clientY, el };
    this.pointer = { x: e.clientX, y: e.clientY };
    window.addEventListener('pointermove', this.onMove, true);
    window.addEventListener('pointerup', this.onUp, true);
    window.addEventListener('pointercancel', this.onCancel, true);
  };

  /** Ends a drag (or a press) without dropping. */
  cancel = (): void => this.end(false);

  /**
   * Ends a drag whose tab left the page (closed, split off or its chat gone
   * while dragged), at once rather than at the next pointer move. Called
   * after the groups change.
   */
  check = (): void => {
    if (this.press_ && !this.press_.el.isConnected) this.end(false);
  };

  private onMove = (e: PointerEvent): void => {
    const p = this.press_;
    if (!p || e.pointerId !== p.pointerId) return;
    // Released where nobody heard it (outside the window): nothing to drop.
    if ((e.buttons & 1) === 0) return this.end(false);
    this.pointer = { x: e.clientX, y: e.clientY };
    if (!this.dragging) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) <= DRAG_THRESHOLD_PX) return;
      this.begin(p);
    }
    e.preventDefault();
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  };

  private onUp = (e: PointerEvent): void => {
    const p = this.press_;
    if (!p || e.pointerId !== p.pointerId) return;
    if (!this.dragging) return this.end(false);
    this.pointer = { x: e.clientX, y: e.clientY };
    this.end(true);
  };

  private onCancel = (e: Event): void => {
    const p = this.press_;
    if (!p) return;
    if (e instanceof PointerEvent && e.pointerId !== p.pointerId) return;
    this.end(false);
  };

  private onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !this.dragging) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.end(false);
  };

  private onClick = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  private begin = (p: Press): void => {
    this.dragging = true;
    try {
      p.el.setPointerCapture(p.pointerId);
    } catch {
      // The pointer is already gone: its up or cancel ends the drag.
    }
    // On the document: a capture lost because the tab left the page is told there.
    document.addEventListener('lostpointercapture', this.onCancel, true);
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('blur', this.onCancel);
    document.documentElement.dataset.tabDragging = '';
    this.source = { id: p.id, group: p.group, label: p.label };
    this.target = null;
  };

  private tick = (): void => {
    this.frame = 0;
    const p = this.press_;
    if (!p || !this.dragging) return;
    if (!p.el.isConnected) return this.end(false);
    this.moveGhost();
    const scrolled = this.scrollRow();
    const next = this.targetAt(p, this.pointer.x, this.pointer.y);
    if (!sameTarget(next, this.target)) this.target = next;
    // Held at a row's side: it keeps scrolling, frame by frame, with the pointer still.
    if (scrolled) this.frame = requestAnimationFrame(this.tick);
  };

  /**
   * A tab held near either side of a tab row that has more to scroll scrolls
   * it that way (faster the nearer the side), so a tab can be put anywhere in
   * a long row. Whether it scrolled.
   */
  private scrollRow = (): boolean => {
    const { x, y } = this.pointer;
    for (const el of this.groups.values()) {
      if (!el.isConnected || el.closest('[hidden]')) continue;
      const list = el.querySelector<HTMLElement>(':scope > [data-group-tabrow] [role="tablist"]');
      if (!list) continue;
      const b = list.getBoundingClientRect();
      if (!inside(b, x, y)) continue;
      const edge = Math.min(SCROLL_EDGE_PX, b.width / 4);
      const by =
        x < b.left + edge
          ? -(1 - (x - b.left) / edge)
          : x >= b.right - edge
            ? 1 - (b.right - x) / edge
            : 0;
      if (by === 0) return false;
      const before = list.scrollLeft;
      list.scrollLeft = before + (Math.round(by * SCROLL_STEP_PX) || Math.sign(by));
      return list.scrollLeft !== before;
    }
    return false;
  };

  private moveGhost = (): void => {
    if (!this.ghostEl) return;
    // Right of the pointer, or left of it near the window's right edge.
    const right = this.pointer.x + 12;
    const x =
      right + this.ghostWidth > window.innerWidth - 4
        ? this.pointer.x - 12 - this.ghostWidth
        : right;
    this.ghostEl.style.transform = `translate3d(${x}px, ${this.pointer.y + 10}px, 0)`;
  };

  /** Where tab `p` would go if released at (x, y). */
  private targetAt = (p: Press, x: number, y: number): DropTarget | null => {
    for (const [group, el] of this.groups) {
      if (!el.isConnected || el.closest('[hidden]')) continue;
      const box = el.getBoundingClientRect();
      if (!inside(box, x, y)) continue;
      // Something over the group there (the Files or Activity drawer) is not the group.
      const over = document.elementFromPoint?.(x, y);
      if (over && !el.contains(over)) continue;
      const row = el.querySelector<HTMLElement>(':scope > [data-group-tabrow]');
      const rowBox = row?.getBoundingClientRect();
      if (row && rowBox && inside(rowBox, x, y)) return this.inRow(p, group, row, rowBox, x);
      const top = rowBox && rowBox.height > 0 ? rowBox.bottom : box.top;
      const h = box.bottom - top;
      const zone = h > 0 ? zoneAt((x - box.left) / box.width, (y - top) / h) : 'middle';
      if (zone !== 'middle' && this.handlers.canSplit(p.id, group, zone))
        return { kind: 'zone', group, zone };
      return group === p.group ? null : { kind: 'zone', group, zone: 'middle' };
    }
    return null;
  };

  /** A place between the tabs of a row, or null where the tab already is. */
  private inRow = (
    p: Press,
    group: string,
    row: HTMLElement,
    rowBox: DOMRect,
    x: number,
  ): DropTarget | null => {
    const all = [...row.querySelectorAll<HTMLElement>('[data-drag-tab]')];
    const others = all.filter((t) => t.dataset.dragTab !== p.id);
    const boxes = others.map((t) => t.getBoundingClientRect());
    let index = boxes.findIndex((b) => x < b.left + b.width / 2);
    if (index < 0) index = boxes.length;
    if (group === p.group) {
      const at = all.findIndex((t) => t.dataset.dragTab === p.id);
      if (at === index) return null;
    }
    const edge = index === 0 ? (boxes[0]?.left ?? rowBox.left) : boxes[index - 1]!.right;
    return { kind: 'tabs', group, index, x: Math.round(edge - rowBox.left) };
  };

  private end = (drop: boolean): void => {
    const p = this.press_;
    const was = this.dragging;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    window.removeEventListener('pointermove', this.onMove, true);
    window.removeEventListener('pointerup', this.onUp, true);
    window.removeEventListener('pointercancel', this.onCancel, true);
    this.press_ = null;
    this.dragging = false;
    if (!p) return;
    if (was) {
      window.removeEventListener('keydown', this.onKey, true);
      window.removeEventListener('blur', this.onCancel);
      document.removeEventListener('lostpointercapture', this.onCancel, true);
      try {
        if (p.el.hasPointerCapture(p.pointerId)) p.el.releasePointerCapture(p.pointerId);
      } catch {
        // Gone with the pointer.
      }
      delete document.documentElement.dataset.tabDragging;
      // The click a drag's release makes lands nowhere.
      window.addEventListener('click', this.onClick, true);
      setTimeout(() => window.removeEventListener('click', this.onClick, true), 0);
    }
    // Where it is released counts, not where the last frame saw it.
    const target =
      drop && was && p.el.isConnected ? this.targetAt(p, this.pointer.x, this.pointer.y) : null;
    this.source = null;
    this.target = null;
    if (target) this.handlers.drop(p.id, target);
  };
}
