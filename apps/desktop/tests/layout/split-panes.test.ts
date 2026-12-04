import { fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet, flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SplitPanes from '../../src/lib/components/layout/SplitPanes.svelte';

/** Each pane says its index. */
const pane = createRawSnippet((i: () => number) => ({
  render: () => `<p>Pane ${i()}</p>`,
}));

/** The split's box reads `width` px wide (jsdom lays nothing out). */
const sized = (width: number): void => {
  const box = document.querySelector<HTMLElement>('[data-split]')!;
  box.getBoundingClientRect = () => new DOMRect(0, 0, width, 500);
};

const pointer = (target: Element, type: string, clientX: number): void => {
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0, pointerId: 1 }),
  );
  flushSync();
};

/** The panes on show (a pane can be there but hidden). */
const panes = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('[data-pane]')]
    .filter((p) => !p.hidden)
    .map((p) => p.textContent!);
const grow = (): number[] =>
  [...document.querySelectorAll<HTMLElement>('[data-pane]')].map((p) =>
    Number.parseFloat(p.style.flexGrow),
  );

const realResizeObserver = globalThis.ResizeObserver;
afterEach(() => {
  globalThis.ResizeObserver = realResizeObserver;
  window.ResizeObserver = realResizeObserver;
});

/**
 * ResizeObservers report a box `width` px wide as soon as they observe, and
 * again on each `resize`.
 */
const observedWidth = (width: number) => {
  const live = new Set<{ cb: ResizeObserverCallback; el: Element }>();
  const report = (w: number): void => {
    for (const o of live) {
      o.cb(
        [{ target: o.el, contentRect: new DOMRect(0, 0, w, 500) } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }
  };
  class Reporting {
    private seen: { cb: ResizeObserverCallback; el: Element } | null = null;
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(el: Element): void {
      this.seen = { cb: this.cb, el };
      live.add(this.seen);
      report(width);
    }
    unobserve(): void {}
    disconnect(): void {
      if (this.seen) live.delete(this.seen);
    }
  }
  globalThis.ResizeObserver = Reporting as unknown as typeof ResizeObserver;
  window.ResizeObserver = globalThis.ResizeObserver;
  return {
    resize: (w: number): void => {
      report(w);
      flushSync();
    },
  };
};

describe('SplitPanes', () => {
  it('shows each pane at its share, with a divider between each two', () => {
    render(SplitPanes, {
      props: { count: 3, sizes: [0.5, 0.25, 0.25], onSizes: vi.fn(), pane, label: 'Resize chats' },
    });
    expect(panes()).toEqual(['Pane 0', 'Pane 1', 'Pane 2']);
    expect(grow()).toEqual([0.5, 0.25, 0.25]);
    const dividers = screen.getAllByRole('separator');
    expect(dividers.map((d) => d.getAttribute('aria-label'))).toEqual([
      'Resize chats 1 and 2',
      'Resize chats 2 and 3',
    ]);
    // A divider's value is where it stands across the whole width, in percent.
    expect(dividers.map((d) => d.getAttribute('aria-valuenow'))).toEqual(['50', '75']);
    expect(dividers[0]!.getAttribute('aria-orientation')).toBe('vertical');
  });

  it('sizes that do not fit the panes show them equal', () => {
    render(SplitPanes, { props: { count: 2, sizes: [1, 0, 3], onSizes: vi.fn(), pane } });
    expect(grow()).toEqual([0.5, 0.5]);
    expect(screen.getByRole('separator').getAttribute('aria-label')).toBe('Resize panes');
  });

  it('a drag moves the divider live and reports the sizes once, on release', () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 2, sizes: [0.5, 0.5], onSizes, pane } });
    // 1001 px: 1000 for the panes, 1 for the divider's line.
    sized(1001);
    const divider = screen.getByRole('separator');
    pointer(divider, 'pointerdown', 500);
    pointer(divider, 'pointermove', 600);
    expect(grow()).toEqual([0.6, 0.4]);
    expect(divider.getAttribute('aria-valuenow')).toBe('60');
    expect(onSizes).not.toHaveBeenCalled();
    pointer(divider, 'pointerup', 600);
    expect(onSizes).toHaveBeenCalledTimes(1);
    expect(onSizes.mock.calls[0]![0]).toEqual([expect.closeTo(0.6), expect.closeTo(0.4)]);
  });

  it('a drag stops at the minimum width of either pane', () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 2, sizes: [0.5, 0.5], onSizes, pane } });
    sized(1001);
    const divider = screen.getByRole('separator');
    pointer(divider, 'pointerdown', 500);
    pointer(divider, 'pointermove', 990);
    pointer(divider, 'pointerup', 990);
    expect(onSizes.mock.calls[0]![0]).toEqual([expect.closeTo(0.72), expect.closeTo(0.28)]);
    pointer(divider, 'pointerdown', 720);
    pointer(divider, 'pointermove', 0);
    pointer(divider, 'pointerup', 0);
    expect(onSizes.mock.calls[1]![0]).toEqual([expect.closeTo(0.28), expect.closeTo(0.72)]);
  });

  it('a divider between three panes moves only its two neighbours', () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 3, sizes: [0.3, 0.35, 0.35], onSizes, pane } });
    sized(1002);
    const [, second] = screen.getAllByRole('separator');
    pointer(second!, 'pointerdown', 700);
    pointer(second!, 'pointermove', 650);
    pointer(second!, 'pointerup', 650);
    expect(onSizes.mock.calls[0]![0]).toEqual([
      expect.closeTo(0.3),
      expect.closeTo(0.3),
      expect.closeTo(0.4),
    ]);
  });

  it('arrow keys, Home and End move a divider', async () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 2, sizes: [0.5, 0.5], onSizes, pane } });
    sized(1001);
    const divider = screen.getByRole('separator');
    await fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(onSizes.mock.calls.at(-1)![0]).toEqual([expect.closeTo(0.516), expect.closeTo(0.484)]);
    await fireEvent.keyDown(divider, { key: 'ArrowLeft', shiftKey: true });
    expect(onSizes.mock.calls.at(-1)![0]).toEqual([expect.closeTo(0.436), expect.closeTo(0.564)]);
    await fireEvent.keyDown(divider, { key: 'Home' });
    expect(onSizes.mock.calls.at(-1)![0]).toEqual([expect.closeTo(0.28), expect.closeTo(0.72)]);
    await fireEvent.keyDown(divider, { key: 'End' });
    expect(onSizes.mock.calls.at(-1)![0]).toEqual([expect.closeTo(0.72), expect.closeTo(0.28)]);
    onSizes.mockClear();
    await fireEvent.keyDown(divider, { key: 'a' });
    expect(onSizes).not.toHaveBeenCalled();
  });

  it('a double-click on a divider makes the panes equal', async () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 3, sizes: [0.6, 0.3, 0.1], onSizes, pane } });
    await fireEvent.dblClick(screen.getAllByRole('separator')[1]!);
    expect(onSizes).toHaveBeenCalledWith([1 / 3, 1 / 3, 1 / 3]);
  });

  it('too narrow for every pane at its minimum: the focused pane alone, and why', () => {
    observedWidth(700);
    const onFits = vi.fn();
    render(SplitPanes, {
      props: { count: 3, sizes: [0.4, 0.3, 0.3], onSizes: vi.fn(), pane, focused: 1, onFits },
    });
    expect(panes()).toEqual(['Pane 1']);
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/too narrow/i);
    expect(onFits).toHaveBeenLastCalledWith(false);
  });

  it('wide enough: every pane', () => {
    observedWidth(900);
    const onFits = vi.fn();
    render(SplitPanes, {
      props: { count: 3, sizes: [0.4, 0.3, 0.3], onSizes: vi.fn(), pane, focused: 1, onFits },
    });
    expect(panes()).toEqual(['Pane 0', 'Pane 1', 'Pane 2']);
    expect(screen.queryByRole('status')).toBeNull();
    expect(onFits).toHaveBeenLastCalledWith(true);
  });

  it('crossing the threshold keeps every pane mounted (nothing is drawn again)', () => {
    const ro = observedWidth(900);
    const onFits = vi.fn();
    render(SplitPanes, {
      props: { count: 2, sizes: [0.5, 0.5], onSizes: vi.fn(), pane, focused: 0, onFits },
    });
    const before = [...document.querySelectorAll('[data-pane]')];
    ro.resize(500);
    expect(panes()).toEqual(['Pane 0']);
    expect(onFits).toHaveBeenLastCalledWith(false);
    ro.resize(900);
    expect(panes()).toEqual(['Pane 0', 'Pane 1']);
    expect([...document.querySelectorAll('[data-pane]')]).toEqual(before);
    expect(onFits).toHaveBeenLastCalledWith(true);
  });

  it('a pane never shows below its minimum, whatever its stored share', () => {
    // 1001 px: 1000 for the panes. A share of 0.1 would be 100 px.
    observedWidth(1001);
    render(SplitPanes, { props: { count: 2, sizes: [0.9, 0.1], onSizes: vi.fn(), pane } });
    expect(grow()).toEqual([expect.closeTo(0.72), expect.closeTo(0.28)]);
    for (const p of document.querySelectorAll<HTMLElement>('[data-pane]')) {
      expect(p.style.minWidth).toBe('280px');
    }
    expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('72');
  });

  it('separators: limits from the measured width, aria-controls the pane before', () => {
    observedWidth(1002);
    render(SplitPanes, { props: { count: 2, sizes: [0.5, 0.5], onSizes: vi.fn(), pane } });
    const divider = screen.getByRole('separator');
    expect(divider.getAttribute('aria-valuemin')).toBe('28');
    expect(divider.getAttribute('aria-valuemax')).toBe('72');
    const first = document.querySelector<HTMLElement>('[data-pane="0"]')!;
    expect(first.id).not.toBe('');
    expect(divider.getAttribute('aria-controls')).toBe(first.id);
  });

  it('a pane that goes mid-drag ends the drag; nothing stale is reported', async () => {
    const onSizes = vi.fn();
    const { rerender } = render(SplitPanes, {
      props: { count: 3, sizes: [0.4, 0.3, 0.3], onSizes, pane, keys: ['a', 'b', 'c'] },
    });
    sized(1002);
    const divider = screen.getAllByRole('separator')[1]!;
    pointer(divider, 'pointerdown', 700);
    pointer(divider, 'pointermove', 740);
    await rerender({ count: 2, sizes: [0.6, 0.4], keys: ['a', 'c'] });
    expect(grow()).toEqual([0.6, 0.4]);
    pointer(screen.getByRole('separator'), 'pointermove', 800);
    pointer(screen.getByRole('separator'), 'pointerup', 800);
    expect(onSizes).not.toHaveBeenCalled();
    expect(grow()).toEqual([0.6, 0.4]);
  });

  it('a drag whose pointer capture is lost ends there, keeping where it got to', () => {
    const onSizes = vi.fn();
    render(SplitPanes, { props: { count: 2, sizes: [0.5, 0.5], onSizes, pane } });
    sized(1001);
    const divider = screen.getByRole('separator');
    pointer(divider, 'pointerdown', 500);
    pointer(divider, 'pointermove', 600);
    divider.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1 }));
    flushSync();
    expect(onSizes).toHaveBeenCalledTimes(1);
    expect(onSizes.mock.calls[0]![0]).toEqual([expect.closeTo(0.6), expect.closeTo(0.4)]);
    pointer(divider, 'pointermove', 700);
    pointer(divider, 'pointerup', 700);
    expect(onSizes).toHaveBeenCalledTimes(1);
  });
});
