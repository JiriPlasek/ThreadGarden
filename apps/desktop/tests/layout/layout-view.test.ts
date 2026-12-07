import { fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet, flushSync } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import LayoutView from '../../src/lib/components/layout/LayoutView.svelte';
import { LayoutState, type Group } from '../../src/lib/state/layout.svelte';

/** A level's groups on screen: placed, divided, and the one-group fallback (editor groups spec §1). */

type Tab = { id: string };

const group = createRawSnippet((g: () => Group<Tab>, o: () => { hidden: boolean }) => ({
  render: () =>
    `<div data-g="${g().id}" data-hidden="${o().hidden}">${g()
      .tabs.map((t) => t.id)
      .join(',')}</div>`,
}));

/** Tabs a and b, b split off to the right (or `edge`). */
const twoGroups = (edge: 'right' | 'bottom' = 'right') => {
  const layout = new LayoutState<Tab>();
  layout.open({ id: 'a' });
  layout.open({ id: 'b' });
  layout.split('b', layout.groupOf('a')!, edge);
  return layout;
};

const sizes = (layout: LayoutState<Tab>) =>
  layout.root.kind === 'split' ? layout.root.sizes.map((x) => +x.toFixed(4)) : [];

/** The element placing group `id`. */
const placed = (id: string) =>
  document.querySelector<HTMLElement>(`[data-g="${id}"]`)!.parentElement!;

const realObserver = globalThis.ResizeObserver;
/** The layout box reports this size (as the browser's ResizeObserver would). */
const sized = (width: number, height: number) => {
  class Sized {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(): void {
      this.cb([{ contentRect: { width, height } } as ResizeObserverEntry], this as never);
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver = Sized as never;
  window.ResizeObserver = Sized as never;
};
afterEach(() => {
  globalThis.ResizeObserver = realObserver;
  window.ResizeObserver = realObserver;
});

describe('LayoutView', () => {
  it('one group fills the box with no divider; two get one between them', () => {
    const one = new LayoutState<Tab>();
    one.open({ id: 'a' });
    const { unmount } = render(LayoutView, { props: { layout: one, group } });
    expect(screen.queryByRole('separator')).toBeNull();
    expect(placed('g1').style.width).toBe('100%');
    unmount();

    const layout = twoGroups();
    render(LayoutView, { props: { layout, group } });
    const divider = screen.getByRole('separator', { name: 'Resize groups' });
    expect(divider.getAttribute('aria-orientation')).toBe('vertical');
    expect(divider.getAttribute('aria-valuenow')).toBe('50');
    const right = placed(layout.groupOf('b')!);
    expect(right.style.left).toBe('50%');
    expect(right.style.width).toBe('50%');
  });

  it('a divider drag shows the new sizes at once and keeps them on release', async () => {
    const layout = twoGroups();
    render(LayoutView, { props: { layout, group } });
    const divider = screen.getByRole('separator');
    await fireEvent.pointerDown(divider, { button: 0, clientX: 500, pointerId: 1 });
    await fireEvent.pointerMove(divider, { clientX: 700, pointerId: 1 });
    // Not measured in jsdom: a step is a twentieth.
    expect(placed(layout.groupOf('a')!).style.width).toBe('55%');
    expect(sizes(layout)).toEqual([0.5, 0.5]);
    await fireEvent.pointerUp(divider, { clientX: 700, pointerId: 1 });
    expect(sizes(layout)).toEqual([0.55, 0.45]);
  });

  it('a tree change during a divider drag ends it, unkept', async () => {
    const layout = twoGroups();
    layout.open({ id: 'c' });
    render(LayoutView, { props: { layout, group } });
    const divider = screen.getByRole('separator');
    await fireEvent.pointerDown(divider, { button: 0, clientX: 500, pointerId: 1 });
    await fireEvent.pointerMove(divider, { clientX: 700, pointerId: 1 });
    layout.close(['c']);
    flushSync();
    await fireEvent.pointerUp(divider, { clientX: 700, pointerId: 1 });
    expect(sizes(layout)).toEqual([0.5, 0.5]);
  });

  it('arrow keys along the split resize, Home and End go to the limits, a double-click equalises', async () => {
    const layout = twoGroups();
    render(LayoutView, { props: { layout, group } });
    const divider = screen.getByRole('separator');
    await fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(sizes(layout)).toEqual([0.55, 0.45]);
    // Up and down belong to a column's dividers.
    await fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(sizes(layout)).toEqual([0.55, 0.45]);
    await fireEvent.dblClick(divider);
    expect(sizes(layout)).toEqual([0.5, 0.5]);
  });

  it('groups above each other: a horizontal divider, moved by Up and Down', async () => {
    const layout = twoGroups('bottom');
    render(LayoutView, { props: { layout, group } });
    const divider = screen.getByRole('separator');
    expect(divider.getAttribute('aria-orientation')).toBe('horizontal');
    expect(placed(layout.groupOf('b')!).style.top).toBe('50%');
    await fireEvent.keyDown(divider, { key: 'ArrowUp' });
    expect(sizes(layout)).toEqual([0.45, 0.55]);
  });

  it('too small for every group: the focused one alone, the others mounted and hidden', () => {
    sized(400, 600);
    const layout = twoGroups();
    render(LayoutView, { props: { layout, group } });
    flushSync();
    expect(layout.fits).toBe(false);
    expect(screen.getByRole('status').textContent).toMatch(/not enough room/i);
    expect(screen.queryByRole('separator')).toBeNull();
    const a = layout.groupOf('a')!;
    const b = layout.groupOf('b')!;
    // b (split off last) has the focus.
    expect(placed(b).hidden).toBe(false);
    expect(placed(b).style.width).toBe('100%');
    expect(placed(a).hidden).toBe(true);
    // Still in the page (its view, edits and scroll kept).
    expect(document.querySelector(`[data-g="${a}"]`)).not.toBeNull();
  });

  it('room for every group: their minimums kept, and the layout told it fits', () => {
    sized(1000, 600);
    const layout = twoGroups();
    layout.resize(layout.root.id, [0.9, 0.1]);
    render(LayoutView, { props: { layout, group } });
    flushSync();
    expect(layout.fits).toBe(true);
    expect(placed(layout.groupOf('b')!).style.width).toBe('28%');
  });
});
