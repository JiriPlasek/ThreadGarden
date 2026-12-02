import { afterEach, describe, expect, it, vi } from 'vitest';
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
