/**
 * Where an item goes on the bottom bar, read from the page. What is seen there
 * stands in a row, and the free space between the two sides is one of it.
 */
import type { BarItemId, BarSide } from './items';

export type BarPlace = { list: BarSide; before: BarItemId | null };

/** `id` null: the free space. */
type Seen = { id: BarItemId | null; el: HTMLElement };

/** The item an event on the bar is about; null: none (the free space, "⋯"). */
export const barItemOf = (target: EventTarget | null): BarItemId | null => {
  const el = target instanceof Element ? target.closest<HTMLElement>('[data-bar-item]') : null;
  return (el?.dataset.barItem as BarItemId | undefined) ?? null;
};

/** From the left; without what gave way or has nothing to show. */
const seenOn = (footer: HTMLElement): Seen[] =>
  [...footer.querySelectorAll<HTMLElement>(':scope > [data-bar-item], :scope > [data-bar-space]')]
    .filter(
      (el) =>
        el.dataset.barSpace !== undefined ||
        (el.dataset.folded === undefined && el.childElementCount > 0),
    )
    .map((el) => ({ id: barItemOf(el), el }));

/** What is seen beside `item`, and how many of that stand before it (-1: it isn't seen itself). */
const beside = (footer: HTMLElement, item: BarItemId): { others: Seen[]; now: number } => {
  const seen = seenOn(footer);
  return {
    others: seen.filter((s) => s.id !== item),
    now: seen.findIndex((s) => s.id === item),
  };
};

/** The place with `k` of the others before it. */
const placeAfter = (others: readonly Seen[], k: number): BarPlace => ({
  list: k <= others.findIndex((s) => s.id === null) ? 'left' : 'right',
  before: others[k]?.id ?? null,
});

const middle = (el: HTMLElement): number => {
  const box = el.getBoundingClientRect();
  return box.left + box.width / 2;
};

/**
 * Where `item` goes for a pointer at `x`: before the first of the others whose
 * middle is right of it. So the middle of the free space parts the two sides,
 * and without any free space the border between them does. Null: it is there
 * already.
 */
export const barPlaceAt = (footer: HTMLElement, x: number, item: BarItemId): BarPlace | null => {
  const { others, now } = beside(footer, item);
  const found = others.findIndex((s) => x < middle(s.el));
  const k = found < 0 ? others.length : found;
  return k === now ? null : placeAfter(others, k);
};

/** The next place to the right (`by` 1) or to the left (-1); null: there is none. */
export const barPlaceBeside = (
  footer: HTMLElement,
  item: BarItemId,
  by: 1 | -1,
): BarPlace | null => {
  const { others, now } = beside(footer, item);
  const k = now + by;
  return now < 0 || k < 0 || k > others.length ? null : placeAfter(others, k);
};
