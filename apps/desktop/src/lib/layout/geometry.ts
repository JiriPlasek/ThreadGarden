/**
 * Where a layout's groups and dividers go in its box (editor groups spec §1).
 * Every group is placed by itself (absolutely, in fractions of the box), so
 * a change of the tree's shape moves a group's element instead of making it
 * again: a chat streaming in a group is never torn down by a split beside it.
 */
import { minSize, type Dir, type Layout } from '../state/layout.svelte';

/** A rectangle in fractions of the layout's box (0–1). */
export type Rect = { x: number; y: number; w: number; h: number };

export type Divider = {
  /** The split it belongs to. */
  split: string;
  /** It stands before this child (between children `index - 1` and `index`). */
  index: number;
  /** The split's direction: a row's dividers are vertical lines. */
  dir: Dir;
  /** Where it stands across the split (0–1, a fraction of the split, not of the box). */
  at: number;
  /** The line itself, in the box: a row's has no width, a column's no height. */
  span: Rect;
  /** The split's rectangle in the box. */
  box: Rect;
};

export type Placement = { groups: Map<string, Rect>; dividers: Divider[] };

/**
 * `shares` with every child at least its minimum (`mins`, fractions of the
 * split): what the small ones lack comes from the others, in proportion to
 * what they have above their minimum. Unchanged when the minimums can't all fit.
 */
export const atLeast = (shares: readonly number[], mins: readonly number[]): number[] => {
  if (mins.reduce((s, x) => s + x, 0) > 1 + 1e-9) return [...shares];
  const lack = shares.reduce((s, x, i) => s + Math.max(0, mins[i]! - x), 0);
  if (lack <= 0) return [...shares];
  const spare = shares.reduce((s, x, i) => s + Math.max(0, x - mins[i]!), 0);
  return shares.map((x, i) => (x <= mins[i]! ? mins[i]! : x - (lack * (x - mins[i]!)) / spare));
};

/**
 * The shares a split shows in a box of `px` (0: not measured): its sizes,
 * each child brought up to its minimum (`minSize`) when they all fit.
 */
export const shownShares = <T>(
  split: Extract<Layout<T>, { kind: 'split' }>,
  extentPx: number,
): number[] => {
  if (extentPx <= 0) return [...split.sizes];
  const axis = split.dir === 'row' ? 'width' : 'height';
  return atLeast(
    split.sizes,
    split.children.map((c) => minSize(c, axis) / extentPx),
  );
};

/** Where every group and divider goes in a box of `px` (0 × 0 while not measured). */
export const place = <T>(root: Layout<T>, px: { width: number; height: number }): Placement => {
  const groups = new Map<string, Rect>();
  const dividers: Divider[] = [];
  const walk = (l: Layout<T>, r: Rect): void => {
    if (l.kind === 'group') {
      groups.set(l.id, r);
      return;
    }
    const row = l.dir === 'row';
    const shares = shownShares(l, row ? r.w * px.width : r.h * px.height);
    let at = 0;
    l.children.forEach((c, i) => {
      if (i > 0) {
        dividers.push({
          split: l.id,
          index: i,
          dir: l.dir,
          at,
          span: row
            ? { x: r.x + at * r.w, y: r.y, w: 0, h: r.h }
            : { x: r.x, y: r.y + at * r.h, w: r.w, h: 0 },
          box: r,
        });
      }
      const s = shares[i]!;
      walk(
        c,
        row
          ? { x: r.x + at * r.w, y: r.y, w: s * r.w, h: r.h }
          : { x: r.x, y: r.y + at * r.h, w: r.w, h: s * r.h },
      );
      at += s;
    });
  };
  walk(root, { x: 0, y: 0, w: 1, h: 1 });
  return { groups, dividers };
};

/**
 * `from` with divider `d` (between children d-1 and d) moved by `dx` px in a
 * split `extentPx` long: the two children beside it trade room, each keeping
 * its minimum (`minsPx`). Unmeasured (0), a step is a twentieth, with no minimum.
 */
export const movedSizes = (
  from: readonly number[],
  d: number,
  dx: number,
  extentPx: number,
  minsPx: readonly number[],
): number[] => {
  const a = from[d - 1]!;
  const b = from[d]!;
  const pair = a + b;
  let minA = extentPx > 0 ? minsPx[d - 1]! / extentPx : 0;
  let minB = extentPx > 0 ? minsPx[d]! / extentPx : 0;
  // Minimums the pair can't hold both: each keeps its part of what there is.
  if (minA + minB > pair)
    [minA, minB] = [(pair * minA) / (minA + minB), (pair * minB) / (minA + minB)];
  const step = extentPx > 0 ? dx / extentPx : Math.sign(dx) * 0.05;
  const left = Math.min(pair - minB, Math.max(minA, a + step));
  return from.map((x, i) => (i === d - 1 ? left : i === d ? pair - left : x));
};
