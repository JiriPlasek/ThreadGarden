import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabDrag, type DropTarget } from '../../src/lib/layout/tab-drag.svelte';
import type { Edge } from '../../src/lib/state/layout.svelte';

/**
 * Dragging a tab to a group's edge, its middle or its tab row (editor groups
 * spec §1, Review Focus 1): pointer events only, every way a drag can end.
 */

type Box = { left: number; top: number; width: number; height: number };
const rectOf = (b: Box): DOMRect =>
  ({
    ...b,
    x: b.left,
    y: b.top,
    right: b.left + b.width,
    bottom: b.top + b.height,
    toJSON: () => b,
  }) as DOMRect;
const boxed = <E extends Element>(el: E, b: Box): E => {
  el.getBoundingClientRect = () => rectOf(b);
  return el;
};

/**
 * Two groups side by side, 400 × 300 each: a 30 px tab row (tabs 100 px
 * wide), then content. Group g1 holds a and b, g2 holds c.
 */
const setup = (o: { canSplit?: (id: string, group: string, edge: Edge) => boolean } = {}) => {
  const drops: { id: string; target: DropTarget }[] = [];
  const drag = new TabDrag({
    canSplit: o.canSplit ?? (() => true),
    drop: (id, target) => drops.push({ id, target }),
  });
  const tabs = new Map<string, HTMLElement>();
  const groups = [
    { id: 'g1', left: 0, tabs: ['a', 'b'] },
    { id: 'g2', left: 400, tabs: ['c'] },
  ].map((g) => {
    const el = boxed(document.createElement('div'), {
      left: g.left,
      top: 0,
      width: 400,
      height: 300,
    });
    const row = boxed(document.createElement('div'), {
      left: g.left,
      top: 0,
      width: 400,
      height: 30,
    });
    row.dataset.groupTabrow = '';
    g.tabs.forEach((id, i) => {
      const tab = boxed(document.createElement('div'), {
        left: g.left + i * 100,
        top: 0,
        width: 100,
        height: 30,
      });
      tab.dataset.dragTab = id;
      const close = document.createElement('button');
      close.dataset.close = id;
      tab.append(close);
      tab.addEventListener('pointerdown', (e) => drag.press(e, { id, group: g.id, label: id }));
      row.append(tab);
      tabs.set(id, tab);
    });
    el.append(row);
    document.body.append(el);
    const action = drag.group(el, g.id);
    return { ...g, el, action };
  });
  const outside = boxed(document.createElement('aside'), {
    left: 800,
    top: 0,
    width: 200,
    height: 300,
  });
  document.body.append(outside);
  return { drag, drops, tabs, groups, outside };
};

const pointer = (
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  over: PointerEventInit = {},
) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      pointerId: 7,
      pointerType: 'mouse',
      ...over,
    }),
  );

/** Runs the frame the controller waits for, then Svelte's updates. */
const frame = () => {
  vi.advanceTimersByTime(20);
  flushSync();
};

/** Presses tab `id` at (x, y) and moves past the threshold to (tx, ty). */
const start = (tab: HTMLElement, x: number, y: number, tx: number, ty: number) => {
  pointer(tab, 'pointerdown', x, y);
  pointer(tab, 'pointermove', x + 2, y);
  pointer(tab, 'pointermove', tx, ty);
  frame();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('starting and dropping', () => {
  it('a press that moves less than 4 px is a click, not a drag', () => {
    const { drag, drops, tabs } = setup();
    const clicks = vi.fn();
    tabs.get('a')!.addEventListener('click', clicks);
    pointer(tabs.get('a')!, 'pointerdown', 50, 15);
    pointer(tabs.get('a')!, 'pointermove', 53, 15);
    frame();
    expect(drag.source).toBeNull();
    pointer(tabs.get('a')!, 'pointerup', 53, 15);
    tabs.get('a')!.click();
    expect(clicks).toHaveBeenCalledOnce();
    expect(drops).toEqual([]);
  });

  it("over another group's middle: dropped there; the click after the drag goes nowhere", () => {
    const { drag, drops, tabs } = setup();
    const clicks = vi.fn();
    tabs.get('a')!.addEventListener('click', clicks);
    start(tabs.get('a')!, 50, 15, 600, 160);
    expect(drag.source?.id).toBe('a');
    expect(drag.target).toEqual({ kind: 'zone', group: 'g2', zone: 'middle' });
    pointer(window, 'pointerup', 600, 160);
    tabs.get('a')!.click();
    expect(drops).toEqual([{ id: 'a', target: { kind: 'zone', group: 'g2', zone: 'middle' } }]);
    expect(clicks).not.toHaveBeenCalled();
    expect(drag.source).toBeNull();
    expect(drag.target).toBeNull();
  });

  it('the outer quarter of a group is its edge', () => {
    const { drag, tabs } = setup();
    const at = (x: number, y: number) => {
      pointer(window, 'pointermove', x, y);
      frame();
      return drag.target;
    };
    start(tabs.get('a')!, 50, 15, 600, 160);
    expect(at(410, 160)).toEqual({ kind: 'zone', group: 'g2', zone: 'left' });
    expect(at(790, 160)).toEqual({ kind: 'zone', group: 'g2', zone: 'right' });
    expect(at(600, 40)).toEqual({ kind: 'zone', group: 'g2', zone: 'top' });
    expect(at(600, 295)).toEqual({ kind: 'zone', group: 'g2', zone: 'bottom' });
    // Its own group, the other tab still in it: it can split off there too.
    expect(at(390, 160)).toEqual({ kind: 'zone', group: 'g1', zone: 'right' });
    // Its own group's middle: nothing to do.
    expect(at(200, 160)).toBeNull();
  });

  it("an edge it can't split onto (four groups, or its own group's only tab) is the middle or nothing", () => {
    const { drag, drops, tabs } = setup({ canSplit: (id, group) => group !== 'g2' && id !== 'c' });
    start(tabs.get('a')!, 50, 15, 410, 160);
    expect(drag.target).toEqual({ kind: 'zone', group: 'g2', zone: 'middle' });
    pointer(window, 'pointerup', 410, 160);
    // c is g2's only tab: over its own group nothing happens.
    start(tabs.get('c')!, 450, 15, 410, 160);
    expect(drag.target).toBeNull();
    pointer(window, 'pointerup', 410, 160);
    expect(drops).toHaveLength(1);
  });

  it('over a tab row: an insertion mark between tabs; a place that changes nothing is none', () => {
    const { drag, drops, tabs } = setup();
    start(tabs.get('c')!, 450, 15, 120, 15);
    // Past a's middle and before b's: index 1, the mark at a's right side.
    expect(drag.target).toEqual({ kind: 'tabs', group: 'g1', index: 1, x: 100 });
    pointer(window, 'pointermove', 20, 15);
    frame();
    expect(drag.target).toEqual({ kind: 'tabs', group: 'g1', index: 0, x: 0 });
    pointer(window, 'pointerup', 20, 15);
    expect(drops).toEqual([{ id: 'c', target: { kind: 'tabs', group: 'g1', index: 0, x: 0 } }]);
    // a at the start of its own row already: nothing.
    start(tabs.get('a')!, 50, 15, 30, 15);
    pointer(window, 'pointermove', 20, 15);
    frame();
    expect(drag.target).toBeNull();
    // Past b: a moves to the end.
    pointer(window, 'pointermove', 190, 15);
    frame();
    expect(drag.target).toEqual({ kind: 'tabs', group: 'g1', index: 1, x: 200 });
  });

  it('a drag that starts on the close button drags the tab and closes nothing', () => {
    const { drag, drops, tabs } = setup();
    const button = tabs.get('a')!.querySelector('button')!;
    const closes = vi.fn();
    button.addEventListener('click', closes);
    pointer(button, 'pointerdown', 90, 15);
    pointer(button, 'pointermove', 95, 15);
    pointer(button, 'pointermove', 600, 160);
    frame();
    expect(drag.source?.id).toBe('a');
    pointer(window, 'pointerup', 600, 160);
    button.click();
    expect(closes).not.toHaveBeenCalled();
    expect(drops).toHaveLength(1);
  });

  it('touch presses are left to the strip (no drag)', () => {
    const { drag, tabs } = setup();
    pointer(tabs.get('a')!, 'pointerdown', 50, 15, { pointerType: 'touch' });
    pointer(tabs.get('a')!, 'pointermove', 300, 15, { pointerType: 'touch' });
    frame();
    expect(drag.source).toBeNull();
  });
});

describe('every way a drag is cancelled leaves everything as it was', () => {
  const dragging = () => {
    const env = setup();
    start(env.tabs.get('a')!, 50, 15, 600, 160);
    expect(env.drag.source).not.toBeNull();
    return env;
  };
  const expectCancelled = (env: ReturnType<typeof setup>) => {
    flushSync();
    expect(env.drag.source).toBeNull();
    expect(env.drag.target).toBeNull();
    expect(env.drops).toEqual([]);
    expect(document.documentElement.dataset.tabDragging).toBeUndefined();
  };

  it('released outside every group (over the Files panel)', () => {
    const env = dragging();
    pointer(window, 'pointermove', 900, 160);
    frame();
    expect(env.drag.target).toBeNull();
    pointer(env.outside, 'pointerup', 900, 160);
    expectCancelled(env);
  });

  it('Esc: the drag ends, and Esc goes no further (it never stops a turn)', () => {
    const env = dragging();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    window.removeEventListener('keydown', heard);
    expect(heard).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    pointer(window, 'pointerup', 600, 160);
    expectCancelled(env);
  });

  it('the pointer cancelled, or its capture lost', () => {
    const env = dragging();
    pointer(window, 'pointercancel', 600, 160);
    expectCancelled(env);
    const again = dragging();
    again.tabs.get('a')!.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 7 }));
    expectCancelled(again);
  });

  it('released outside the window, unheard: the next move has no button held', () => {
    const env = dragging();
    pointer(window, 'pointermove', 600, 160, { buttons: 0 });
    expectCancelled(env);
  });

  it('the window loses focus', () => {
    const env = dragging();
    window.dispatchEvent(new Event('blur'));
    expectCancelled(env);
  });

  it('the dragged tab is gone from the page mid-drag (its chat closed)', () => {
    const env = dragging();
    env.tabs.get('a')!.remove();
    pointer(window, 'pointermove', 610, 160);
    frame();
    pointer(window, 'pointerup', 610, 160);
    expectCancelled(env);
  });

  it('the dragged tab gone: the capture lost on the document, or the groups changing, end it at once', () => {
    const env = dragging();
    env.tabs.get('a')!.remove();
    // The browser tells the document when the capturing element leaves the page.
    document.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 7 }));
    expectCancelled(env);

    const again = dragging();
    again.tabs.get('a')!.remove();
    // No pointer move, no capture event (WebKitGTK): the groups' change checks.
    again.drag.check();
    expectCancelled(again);
  });

  it('over a drawer lying on a group (the Files panel as a drawer): nowhere', () => {
    const env = dragging();
    const drawer = document.createElement('aside');
    document.body.append(drawer);
    const real = document.elementFromPoint;
    document.elementFromPoint = () => drawer;
    try {
      pointer(window, 'pointermove', 610, 160);
      frame();
      expect(env.drag.target).toBeNull();
      pointer(window, 'pointerup', 610, 160);
      expectCancelled(env);
    } finally {
      document.elementFromPoint = real;
    }
  });

  it('a capture lost by another pointer leaves the drag alone', () => {
    const { drag } = dragging();
    document.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 99 }));
    expect(drag.source).not.toBeNull();
    drag.cancel();
  });
});

describe('a long tab row', () => {
  it('held near its right side, it scrolls each frame until the pointer leaves the side', () => {
    const { tabs, groups } = setup();
    const list = boxed(document.createElement('div'), { left: 0, top: 0, width: 400, height: 30 });
    list.setAttribute('role', 'tablist');
    let left = 0;
    Object.defineProperty(list, 'scrollLeft', {
      get: () => left,
      set: (v: number) => (left = Math.max(0, Math.min(200, v))),
    });
    groups[0]!.el.querySelector('[data-group-tabrow]')!.append(list);
    start(tabs.get('a')!, 50, 15, 396, 15);
    const first = left;
    expect(first).toBeGreaterThan(0);
    // The pointer stays still: the row keeps scrolling, frame by frame.
    frame();
    frame();
    expect(left).toBeGreaterThan(first);
    // Away from the side: it stops.
    pointer(window, 'pointermove', 200, 15);
    frame();
    const stopped = left;
    frame();
    expect(left).toBe(stopped);
    pointer(window, 'pointerup', 200, 15);
  });
});

describe('the ghost', () => {
  it('follows the pointer while dragging and is gone after', () => {
    const { drag, tabs } = setup();
    start(tabs.get('a')!, 50, 15, 600, 160);
    const ghost = document.createElement('div');
    const action = drag.ghost(ghost);
    // Just below and right of the pointer, clear of what it points at.
    expect(ghost.style.transform).toBe('translate3d(612px, 170px, 0)');
    pointer(window, 'pointermove', 650, 170);
    frame();
    expect(ghost.style.transform).toBe('translate3d(662px, 180px, 0)');
    expect(document.documentElement.dataset.tabDragging).toBe('');
    action.destroy();
    pointer(window, 'pointerup', 650, 170);
    expect(document.documentElement.dataset.tabDragging).toBeUndefined();
  });

  it('near the window’s right edge it goes left of the pointer instead', () => {
    const { drag, tabs } = setup();
    start(tabs.get('a')!, 50, 15, window.innerWidth - 50, 160);
    const ghost = document.createElement('div');
    Object.defineProperty(ghost, 'offsetWidth', { value: 200 });
    drag.ghost(ghost);
    expect(ghost.style.transform).toBe(`translate3d(${window.innerWidth - 262}px, 170px, 0)`);
    pointer(window, 'pointerup', window.innerWidth - 50, 160);
  });
});
