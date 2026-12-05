import { describe, expect, it } from 'vitest';
import { atLeast, movedSizes, place } from '../../src/lib/layout/geometry';
import type { Layout } from '../../src/lib/state/layout.svelte';

/** Where each group and divider of a layout goes (editor groups spec §1). */

type Tab = { id: string };
const g = (id: string): Layout<Tab> => ({ kind: 'group', id, tabs: [{ id }], active: id });

const close = (rect: { x: number; y: number; w: number; h: number }) => ({
  x: +rect.x.toFixed(4),
  y: +rect.y.toFixed(4),
  w: +rect.w.toFixed(4),
  h: +rect.h.toFixed(4),
});

describe('place', () => {
  it('one group fills the box, with no divider', () => {
    const p = place(g('a'), { width: 800, height: 600 });
    expect(p.groups.get('a')).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(p.dividers).toEqual([]);
  });

  it('nests rows and columns by their sizes, a divider between each pair', () => {
    const root: Layout<Tab> = {
      kind: 'split',
      id: 'r',
      dir: 'row',
      sizes: [0.6, 0.4],
      children: [
        g('a'),
        { kind: 'split', id: 'c', dir: 'column', sizes: [0.5, 0.5], children: [g('b'), g('c')] },
      ],
    };
    const p = place(root, { width: 1000, height: 800 });
    expect(close(p.groups.get('a')!)).toEqual({ x: 0, y: 0, w: 0.6, h: 1 });
    expect(close(p.groups.get('b')!)).toEqual({ x: 0.6, y: 0, w: 0.4, h: 0.5 });
    expect(close(p.groups.get('c')!)).toEqual({ x: 0.6, y: 0.5, w: 0.4, h: 0.5 });
    expect(p.dividers.map((d) => [d.split, d.index, d.dir, +d.at.toFixed(4)])).toEqual([
      ['r', 1, 'row', 0.6],
      ['c', 1, 'column', 0.5],
    ]);
    // The column's divider spans only the right part.
    const col = p.dividers[1]!;
    expect(close(col.span)).toEqual({ x: 0.6, y: 0.5, w: 0.4, h: 0 });
  });

  it('gives every group its minimum when the box has room for all of them', () => {
    const root: Layout<Tab> = {
      kind: 'split',
      id: 'r',
      dir: 'row',
      sizes: [0.9, 0.1],
      children: [g('a'), g('b')],
    };
    const p = place(root, { width: 1000, height: 600 });
    expect(+p.groups.get('b')!.w.toFixed(4)).toBe(0.28);
    // Unknown size (not measured yet): the stored shares as they are.
    expect(+place(root, { width: 0, height: 0 }).groups.get('b')!.w.toFixed(4)).toBe(0.1);
  });
});

describe('atLeast', () => {
  it('takes what the small ones lack from the others, in proportion to their spare', () => {
    expect(atLeast([0.7, 0.2, 0.1], [0.2, 0.2, 0.2]).map((x) => +x.toFixed(4))).toEqual([
      0.6, 0.2, 0.2,
    ]);
    // Minimums that can't all fit: unchanged.
    expect(atLeast([0.5, 0.5], [0.6, 0.6])).toEqual([0.5, 0.5]);
  });
});

describe('movedSizes', () => {
  it('a divider trades room between its two neighbours, each keeping its minimum', () => {
    expect(movedSizes([0.5, 0.5], 1, 100, 1000, [280, 280]).map((x) => +x.toFixed(4))).toEqual([
      0.6, 0.4,
    ]);
    expect(movedSizes([0.5, 0.5], 1, 900, 1000, [280, 280]).map((x) => +x.toFixed(4))).toEqual([
      0.72, 0.28,
    ]);
    // A nested split on the right needs more: its minimum is its own.
    expect(movedSizes([0.5, 0.5], 1, 900, 1000, [280, 560]).map((x) => +x.toFixed(4))).toEqual([
      0.44, 0.56,
    ]);
    expect(
      movedSizes([0.3, 0.3, 0.4], 2, -1000, 1000, [280, 280, 280]).map((x) => +x.toFixed(4)),
    ).toEqual([0.3, 0.28, 0.42]);
  });

  it('unmeasured, a step is a twentieth with no minimum', () => {
    expect(movedSizes([0.5, 0.5], 1, 16, 0, [280, 280]).map((x) => +x.toFixed(4))).toEqual([
      0.55, 0.45,
    ]);
  });
});
