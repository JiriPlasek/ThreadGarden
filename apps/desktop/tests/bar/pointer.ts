import { tick } from 'svelte';

/** Tells `target` of the mouse at (x, y), with its left button held until `pointerup`. */
export const pointer = (
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  over: PointerEventInit = {},
): boolean =>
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

/** The frame a drag waits for before it looks where the pointer is. */
export const frame = async (): Promise<void> => {
  await new Promise((done) => requestAnimationFrame(done));
  await tick();
};

/** Moves the mouse to (x, y), and what is dragged with it. */
export const moveTo = async (x: number, y: number): Promise<void> => {
  pointer(window, 'pointermove', x, y);
  await frame();
};

/** The name beside the pointer; null: nothing is dragged. */
export const ghost = (): string | null =>
  document.querySelector('[data-drag-ghost]')?.textContent?.trim() ?? null;
