/**
 * Where an item of the bottom bar goes, read from the page: on the bar, where
 * what is seen stands in a row with the free space between the two sides as one
 * of it, and in Settings, where each list has its rows.
 */
import type { BarItemId, BarList } from './items';

export type BarPlace = { list: BarList; before: BarItemId | null };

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

/** How many of `els` a pointer has passed, by their middles. */
const passed = (els: readonly HTMLElement[], isPast: (el: HTMLElement) => boolean): number => {
  const next = els.findIndex((el) => !isPast(el));
  return next < 0 ? els.length : next;
};

/**
 * Where `item` goes for a pointer at `x`: before the first of the others whose
 * middle is right of it. So the middle of the free space parts the two sides,
 * and without any free space the border between them does. Null: it is there
 * already.
 */
export const barPlaceAt = (footer: HTMLElement, x: number, item: BarItemId): BarPlace | null => {
  const { others, now } = beside(footer, item);
  const k = passed(
    others.map((s) => s.el),
    (el) => x >= middle(el),
  );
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

/** How many of `rows`, in a list from the top, a pointer at `y` has passed. */
export const rowsPassed = (rows: readonly HTMLElement[], y: number): number =>
  passed(rows, (el) => {
    const box = el.getBoundingClientRect();
    return y >= box.top + box.height / 2;
  });

const contains = (box: DOMRect, x: number, y: number): boolean =>
  x >= box.left && x < box.right && y >= box.top && y < box.bottom;

/**
 * Where `item` goes for a pointer at (x, y) in Settings, whose lists
 * (`[data-bar-list]`) are in `lists`: into the one under it, before the first of
 * its other rows (`[data-bar-row]`) whose middle is below. Null: it is there
 * already, or no list is there.
 */
export const listPlaceAt = (
  lists: HTMLElement,
  x: number,
  y: number,
  item: BarItemId,
): BarPlace | null => {
  const list = [...lists.querySelectorAll<HTMLElement>('[data-bar-list]')].find((el) =>
    contains(el.getBoundingClientRect(), x, y),
  );
  if (!list) return null;
  const rows = [...list.querySelectorAll<HTMLElement>('[data-bar-row]')];
  const others = rows.filter((el) => el.dataset.barRow !== item);
  const k = rowsPassed(others, y);
  if (rows[k]?.dataset.barRow === item) return null;
  return {
    list: list.dataset.barList as BarList,
    before: (others[k]?.dataset.barRow as BarItemId | undefined) ?? null,
  };
};
