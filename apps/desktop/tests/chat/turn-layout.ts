import { vi } from 'vitest';

/**
 * jsdom lays nothing out: with this, a Turns box reports what the browser
 * would (its content is its spacer's height, shown up to 320px, and its
 * scrollTop stays within that); every other element, 0 and jsdom's own
 * scrollTop. While `hidden` (its chat behind a file tab), a box reads all
 * zeros, as one with no layout does. Call `install` before each test and
 * `restore` after it.
 */
export const turnLayout = () => {
  const real = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
  const state = { hidden: false };
  const spacer = (el: Element): number =>
    parseFloat((el.firstElementChild as HTMLElement | null)?.style.height ?? '0') || 0;
  const isBox = (el: Element): boolean => el.hasAttribute('data-turn-scroll');
  const install = (): void => {
    state.hidden = false;
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return isBox(this) && !state.hidden ? spacer(this) : 0;
    });
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return isBox(this) && !state.hidden ? Math.min(spacer(this), 320) : 0;
    });
    const tops = new WeakMap<Element, number>();
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) {
        if (!isBox(this)) return real.get!.call(this);
        return state.hidden ? 0 : (tops.get(this) ?? 0);
      },
      set(this: Element, y: number) {
        if (!isBox(this)) return real.set!.call(this, y);
        if (state.hidden) return;
        tops.set(this, Math.max(0, Math.min(y, this.scrollHeight - this.clientHeight)));
      },
    });
  };
  const restore = (): void => {
    vi.restoreAllMocks();
    Object.defineProperty(Element.prototype, 'scrollTop', real);
  };
  return { state, install, restore };
};
