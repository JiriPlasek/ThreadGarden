import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dragScroll } from '../../src/lib/actions/drag-scroll';

/** A horizontal list of three buttons, 600 px of content in a 200 px box. */
const setup = (content = 600, box = 200) => {
  const list = document.createElement('ul');
  Object.defineProperty(list, 'scrollWidth', { configurable: true, get: () => content });
  Object.defineProperty(list, 'clientWidth', { configurable: true, get: () => box });
  const clicks: string[] = [];
  const buttons = ['a', 'b', 'c'].map((name) => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = name;
    button.addEventListener('click', () => clicks.push(name));
    li.append(button);
    list.append(li);
    return button;
  });
  document.body.append(list);
  const action = dragScroll(list);
  return { list, buttons, clicks, action };
};

const pointer = (
  target: Element,
  type: string,
  clientX: number,
  over: Partial<PointerEventInit> = {},
): boolean =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      ...over,
    }),
  );

/** A move with the main button held. */
const held = { buttons: 1 };

/** A press at `from`, moves to each of `to`, a release at the last, then the click it causes. */
const drag = (target: Element, from: number, ...to: number[]): void => {
  pointer(target, 'pointerdown', from, held);
  for (const x of to) pointer(target, 'pointermove', x, held);
  pointer(target, 'pointerup', to.at(-1) ?? from);
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('dragScroll', () => {
  it('a press and drag scrolls the list sideways', () => {
    const { list, buttons } = setup();
    list.scrollLeft = 100;
    pointer(buttons[1]!, 'pointerdown', 300, held);
    pointer(buttons[1]!, 'pointermove', 280, held);
    pointer(buttons[1]!, 'pointermove', 240, held);
    expect(list.scrollLeft).toBe(160);
    pointer(buttons[1]!, 'pointermove', 340, held);
    expect(list.scrollLeft).toBe(60);
    pointer(buttons[1]!, 'pointerup', 340);
  });

  it('a drag does not click the item it started on', () => {
    const { buttons, clicks } = setup();
    drag(buttons[0]!, 300, 290, 250);
    expect(clicks).toEqual([]);
  });

  it('a plain click still clicks, also right after a drag', () => {
    const { buttons, clicks } = setup();
    drag(buttons[0]!, 300, 250);
    drag(buttons[2]!, 300);
    expect(clicks).toEqual(['c']);
  });

  it('a wobble of a few pixels is still a click', () => {
    const { list, buttons, clicks } = setup();
    drag(buttons[1]!, 300, 302, 298);
    expect(clicks).toEqual(['b']);
    expect(list.scrollLeft).toBe(0);
  });

  it('only the main mouse button drags; touch keeps its own scrolling', () => {
    const { list, buttons } = setup();
    pointer(buttons[0]!, 'pointerdown', 300, { button: 1 });
    pointer(buttons[0]!, 'pointermove', 200, { button: 1 });
    expect(list.scrollLeft).toBe(0);
    pointer(buttons[0]!, 'pointerup', 200, { button: 1 });
    pointer(buttons[0]!, 'pointerdown', 300, { pointerType: 'touch' });
    pointer(buttons[0]!, 'pointermove', 200, { pointerType: 'touch' });
    expect(list.scrollLeft).toBe(0);
  });

  it('the vertical wheel scrolls sideways while the list overflows', () => {
    const { list } = setup();
    const wheel = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    list.dispatchEvent(wheel);
    expect(list.scrollLeft).toBe(120);
    expect(wheel.defaultPrevented).toBe(true);
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true, cancelable: true }));
    expect(list.scrollLeft).toBe(70);
  });

  it('wheel lines count as lines of text', () => {
    const { list } = setup();
    list.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 3,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        cancelable: true,
      }),
    );
    expect(list.scrollLeft).toBe(48);
  });

  it('the wheel is left alone when the list fits, or already goes sideways', () => {
    const fitting = setup(200, 200);
    const wheel = new WheelEvent('wheel', { deltaY: 120, cancelable: true });
    fitting.list.dispatchEvent(wheel);
    expect(fitting.list.scrollLeft).toBe(0);
    expect(wheel.defaultPrevented).toBe(false);

    const { list } = setup();
    const sideways = new WheelEvent('wheel', { deltaX: 80, deltaY: 10, cancelable: true });
    list.dispatchEvent(sideways);
    expect(sideways.defaultPrevented).toBe(false);
  });

  it('a press released outside the list, without a drag, leaves nothing armed', () => {
    const { list, buttons } = setup();
    pointer(buttons[0]!, 'pointerdown', 300, held);
    pointer(buttons[0]!, 'pointermove', 302, held);
    // Down into the chat and released there: the list never hears the release.
    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    // Back over the list with no button held: a hover, not a drag.
    pointer(buttons[0]!, 'pointermove', 200);
    pointer(buttons[0]!, 'pointermove', 100);
    expect(list.scrollLeft).toBe(0);
    expect(list.dataset.dragging).toBeUndefined();
  });

  it('a drag that loses its pointer capture stops', () => {
    const { list, buttons } = setup();
    pointer(buttons[0]!, 'pointerdown', 300, held);
    pointer(buttons[0]!, 'pointermove', 250, held);
    expect(list.dataset.dragging).toBe('');
    list.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1 }));
    expect(list.dataset.dragging).toBeUndefined();
    pointer(buttons[0]!, 'pointermove', 100, held);
    expect(list.scrollLeft).toBe(50);
  });

  it('a new press clears a drag mark left behind', () => {
    const { list, buttons } = setup();
    list.dataset.dragging = '';
    pointer(buttons[0]!, 'pointerdown', 300, held);
    expect(list.dataset.dragging).toBeUndefined();
  });

  it('the focus a mouse press gives an item does not scroll the list', () => {
    const { buttons } = setup();
    const into = vi.fn();
    buttons[2]!.scrollIntoView = into;
    pointer(buttons[2]!, 'pointerdown', 300, held);
    buttons[2]!.focus();
    expect(into).not.toHaveBeenCalled();
  });

  it('focus on an item scrolls it into view', () => {
    const { buttons } = setup();
    const into = vi.fn();
    buttons[2]!.scrollIntoView = into;
    buttons[2]!.focus();
    expect(into).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('fades the edges where there is more to scroll', () => {
    const { list } = setup();
    expect(list.dataset.scrollStart).toBeUndefined();
    expect(list.dataset.scrollEnd).toBe('');
    list.scrollLeft = 400;
    list.dispatchEvent(new Event('scroll'));
    expect(list.dataset.scrollStart).toBe('');
    expect(list.dataset.scrollEnd).toBeUndefined();
  });

  it('stops listening when destroyed', () => {
    const { list, action } = setup();
    action.destroy();
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, cancelable: true }));
    expect(list.scrollLeft).toBe(0);
  });
});

/**
 * A strip of `n` movable items, 100 px each, in a `box` px wide list at the
 * left of the window. `onMove` reorders the DOM as Svelte's keyed `{#each}` does.
 */
const reorderSetup = (n = 3, box = 300) => {
  const list = document.createElement('ul');
  Object.defineProperty(list, 'scrollWidth', { configurable: true, get: () => n * 100 });
  Object.defineProperty(list, 'clientWidth', { configurable: true, get: () => box });
  list.getBoundingClientRect = () => new DOMRect(0, 0, box, 20);
  const clicks: string[] = [];
  const moves: [string, string | null][] = [];
  const drops: number[] = [];
  for (let i = 0; i < n; i++) {
    const key = String.fromCharCode(97 + i);
    const li = document.createElement('li');
    li.dataset.reorderKey = key;
    li.getBoundingClientRect = () =>
      new DOMRect([...list.children].indexOf(li) * 100 - list.scrollLeft, 0, 100, 20);
    const button = document.createElement('button');
    button.textContent = key;
    button.addEventListener('click', () => clicks.push(key));
    li.append(button);
    list.append(li);
  }
  document.body.append(list);
  const byKey = (key: string): HTMLElement =>
    list.querySelector<HTMLElement>(`[data-reorder-key="${key}"]`)!;
  const order = (): string[] =>
    [...list.children].map((li) => (li as HTMLElement).dataset.reorderKey!);
  const action = dragScroll(list, {
    onMove: (key, before) => {
      moves.push([key, before]);
      list.insertBefore(byKey(key), before === null ? null : byKey(before));
    },
    onDrop: () => drops.push(drops.length),
  });
  const button = (key: string): HTMLButtonElement => byKey(key).querySelector('button')!;
  return { list, clicks, moves, drops, order, button, action };
};

describe('dragScroll moving items', () => {
  let frames: FrameRequestCallback[] = [];
  const runFrame = (): void => {
    for (const f of frames.splice(0)) f(0);
  };
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => (frames = []));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a drag on an item moves it past each neighbour whose middle it crosses', () => {
    const { list, order, moves, drops, button } = reorderSetup();
    pointer(button('a'), 'pointerdown', 50, held);
    pointer(button('a'), 'pointermove', 60, held);
    expect(moves).toEqual([]);
    expect(list.querySelector('[data-reorder-key="a"]')!.hasAttribute('data-moving')).toBe(true);
    pointer(button('a'), 'pointermove', 140, held);
    expect(moves).toEqual([]);
    pointer(button('a'), 'pointermove', 160, held);
    expect(moves).toEqual([['a', 'c']]);
    expect(order()).toEqual(['b', 'a', 'c']);
    // Now a sits where b was: it stays put until the pointer passes c's middle.
    pointer(button('a'), 'pointermove', 200, held);
    expect(moves).toHaveLength(1);
    // The strip itself does not scroll while an item moves.
    expect(list.scrollLeft).toBe(0);
    expect(drops).toEqual([]);
    pointer(button('a'), 'pointerup', 200);
    expect(drops).toHaveLength(1);
    expect(list.querySelector('[data-moving]')).toBeNull();
  });

  it('moves an item leftwards, and to the end past the last middle', () => {
    const { order, moves, button } = reorderSetup();
    pointer(button('c'), 'pointerdown', 250, held);
    pointer(button('c'), 'pointermove', 140, held);
    expect(moves).toEqual([['c', 'b']]);
    pointer(button('c'), 'pointermove', 40, held);
    expect(moves).toEqual([
      ['c', 'b'],
      ['c', 'a'],
    ]);
    expect(order()).toEqual(['c', 'a', 'b']);
    pointer(button('c'), 'pointermove', 260, held);
    expect(moves.at(-1)).toEqual(['c', null]);
    expect(order()).toEqual(['a', 'b', 'c']);
    pointer(button('c'), 'pointerup', 260);
  });

  it('a move does not click the item; a plain click after it still does', () => {
    const { clicks, button } = reorderSetup();
    drag(button('a'), 50, 120, 160);
    expect(clicks).toEqual([]);
    drag(button('b'), 50);
    expect(clicks).toEqual(['b']);
  });

  it('a drag on the space between items still scrolls the strip', () => {
    const { list, moves } = reorderSetup(6);
    pointer(list, 'pointerdown', 250, held);
    pointer(list, 'pointermove', 200, held);
    pointer(list, 'pointermove', 150, held);
    expect(list.scrollLeft).toBe(100);
    expect(moves).toEqual([]);
    pointer(list, 'pointerup', 150);
  });

  it('an item held near a side scrolls the strip until released', () => {
    const { list, moves, drops, button } = reorderSetup(6);
    pointer(button('b'), 'pointerdown', 150, held);
    pointer(button('b'), 'pointermove', 295, held);
    // Past c's middle (250): b moved once; the strip has not scrolled yet.
    expect(moves).toEqual([['b', 'd']]);
    expect(frames).toHaveLength(1);
    let last = list.scrollLeft;
    for (let i = 0; i < 20; i++) {
      runFrame();
      expect(list.scrollLeft).toBeGreaterThan(last);
      last = list.scrollLeft;
    }
    // Items slid under the held pointer: b went past them.
    expect(moves.length).toBeGreaterThan(1);
    pointer(button('b'), 'pointerup', 295);
    expect(drops).toHaveLength(1);
    runFrame();
    expect(list.scrollLeft).toBe(last);
    expect(frames).toEqual([]);
  });

  it('leaving the side stops the scrolling', () => {
    const { list, button } = reorderSetup(6);
    pointer(button('a'), 'pointerdown', 50, held);
    pointer(button('a'), 'pointermove', 290, held);
    runFrame();
    const scrolled = list.scrollLeft;
    expect(scrolled).toBeGreaterThan(0);
    pointer(button('a'), 'pointermove', 150, held);
    runFrame();
    expect(list.scrollLeft).toBe(scrolled);
    expect(frames).toEqual([]);
    pointer(button('a'), 'pointerup', 150);
  });

  it('Escape ends a move where it is', () => {
    const { list, moves, drops, order, clicks, button } = reorderSetup();
    pointer(button('a'), 'pointerdown', 50, held);
    pointer(button('a'), 'pointermove', 160, held);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(drops).toHaveLength(1);
    expect(list.querySelector('[data-moving]')).toBeNull();
    expect(list.dataset.dragging).toBeUndefined();
    pointer(button('a'), 'pointermove', 260, held);
    expect(moves).toHaveLength(1);
    expect(order()).toEqual(['b', 'a', 'c']);
    pointer(button('a'), 'pointerup', 260);
    button('a').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks).toEqual([]);
    // An Escape after the move is not the strip's.
    const later = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it('a move that is cancelled ends where it is', () => {
    const { list, moves, drops, button } = reorderSetup();
    pointer(button('a'), 'pointerdown', 50, held);
    pointer(button('a'), 'pointermove', 160, held);
    list.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }));
    expect(drops).toHaveLength(1);
    expect(list.querySelector('[data-moving]')).toBeNull();
    pointer(button('a'), 'pointermove', 260, held);
    expect(moves).toHaveLength(1);
  });

  it('a click without a drag neither moves nor drops', () => {
    const { moves, drops, clicks, button } = reorderSetup();
    drag(button('b'), 150, 152);
    expect(clicks).toEqual(['b']);
    expect(moves).toEqual([]);
    expect(drops).toEqual([]);
  });

  it('touch keeps its own scrolling and moves nothing', () => {
    const { list, moves, button } = reorderSetup(6);
    pointer(button('a'), 'pointerdown', 50, { pointerType: 'touch' });
    pointer(button('a'), 'pointermove', 200, { pointerType: 'touch' });
    expect(moves).toEqual([]);
    expect(list.scrollLeft).toBe(0);
  });
});

describe('dragScroll with skip', () => {
  it('leaves a press on a skipped item alone: no scroll, its click goes through', () => {
    const { list, buttons, clicks, action } = setup();
    action.update({ skip: 'button' });
    list.scrollLeft = 100;
    drag(buttons[0]!, 100, 160);
    expect(list.scrollLeft).toBe(100);
    expect(clicks).toEqual(['a']);
    // The space between items still scrolls.
    drag(list, 100, 160);
    expect(list.scrollLeft).toBe(40);
  });
});
