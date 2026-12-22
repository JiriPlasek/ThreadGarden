import { describe, expect, it } from 'vitest';
import { fitBar, LEAVING, type BarFit, type BarWidths } from '../../src/lib/bar/fit';
import type { BarItemId } from '../../src/lib/bar/items';

/**
 * What gives way on the bottom bar, and in which order. Every item is 100 px in
 * full and 40 px in its short form, a machine's chip 50 px; the gaps are 8 px
 * between items and 4 px between machines.
 */
const RIGHT: BarItemId[] = ['updates', 'processes', 'limits', 'stopAll'];

const chips = (n: number, over: Partial<BarWidths['machines'][number]> = {}) =>
  Array.from({ length: n }, () => ({ width: 50, high: 0, hot: false, ...over }));

const widths = (
  room: number,
  o: { items?: BarItemId[]; machines?: BarWidths['machines']; high?: number } = {},
): BarWidths => ({
  room,
  gap: 8,
  items: (o.items ?? RIGHT).map((id) => ({ id, full: 100, short: 40 })),
  machines: o.machines ?? chips(5),
  machineGap: 4,
  plus: 20,
  plusHigh: 40,
  high: o.high ?? 0,
  more: 24,
});

const ALL: BarFit = { short: false, machines: 5, folded: 0, away: [] };

// Four items, five machines and the free space: five gaps of 8.
const FULL = 4 * 100 + (5 * 50 + 4 * 4) + 5 * 8; // 706
const SHORT = 4 * 40 + (5 * 50 + 4 * 4) + 5 * 8; // 466
/** `n` of the machines, "+N" with room for its worst figure, and the short items. */
const folded = (n: number): number => 4 * 40 + (n * 50 + (n - 1) * 4) + (4 + 20 + 40) + 5 * 8;

describe('what gives way', () => {
  it('shows everything in full when it fits', () => {
    expect(fitBar(widths(FULL), null)).toEqual(ALL);
  });

  it('takes every short form at once before anything folds', () => {
    expect(fitBar(widths(FULL - 1), null)).toEqual({ ...ALL, short: true });
    expect(fitBar(widths(SHORT), null)).toEqual({ ...ALL, short: true });
  });

  it('folds machines from the end, down to three', () => {
    const eight = { machines: chips(8) };
    expect(fitBar(widths(folded(5), eight), null)).toEqual({
      short: true,
      machines: 5,
      folded: 3,
      away: [],
    });
    expect(fitBar(widths(folded(5) - 1, eight), null)).toMatchObject({ machines: 4, folded: 4 });
    expect(fitBar(widths(folded(3), eight), null)).toMatchObject({ machines: 3, away: [] });
  });

  it('then sends items away one by one, and only then folds the machines further', () => {
    const eight = { machines: chips(8) };
    // Updates makes room for 40 px and its gap, "⋯" takes 24 px and one.
    expect(fitBar(widths(folded(3) - 1, eight), null)).toMatchObject({
      machines: 3,
      away: ['updates'],
    });
    expect(fitBar(widths(folded(3) - 40 + 24, eight), null).away).toEqual(['updates']);
    expect(fitBar(widths(folded(3) - 40 + 24 - 1, eight), null)).toMatchObject({
      machines: 3,
      away: ['updates', 'processes'],
    });
    expect(fitBar(widths(folded(3) - 80 - 8 + 24 - 1, eight), null)).toMatchObject({
      machines: 2,
      away: ['updates', 'processes'],
    });
  });

  it('sends every item that can leave in the order of the design', () => {
    const items: BarItemId[] = [
      'agentCounts',
      'agents',
      'connection',
      'power',
      'git',
      'scheduled',
      'spend',
      'forecast',
      ...RIGHT,
    ];
    expect(LEAVING).toEqual([
      'agents',
      'git',
      'connection',
      'power',
      'scheduled',
      'spend',
      'agentCounts',
      'updates',
      'forecast',
      'processes',
    ]);
    expect(fitBar(widths(10, { items }), null).away).toEqual(LEAVING);
  });

  it('never sends the machines, the limits or Stop all work away', () => {
    expect(fitBar(widths(10), null)).toEqual({
      short: true,
      machines: 1,
      folded: 4,
      away: ['updates', 'processes'],
    });
    expect(fitBar(widths(10, { machines: [], items: ['limits', 'stopAll'] }), null)).toEqual({
      short: true,
      machines: 0,
      folded: 0,
      away: [],
    });
  });

  it('needs no room at all for nothing', () => {
    expect(fitBar(widths(0, { machines: [], items: [] }), null)).toEqual({
      short: false,
      machines: 0,
      folded: 0,
      away: [],
    });
  });
});

describe('steady', () => {
  const short: BarFit = { ...ALL, short: true };

  it('brings something back only with 16 px to spare', () => {
    expect(fitBar(widths(FULL), short)).toEqual(short);
    expect(fitBar(widths(FULL + 15), short)).toEqual(short);
    expect(fitBar(widths(FULL + 16), short)).toEqual(ALL);
  });

  it('holds for a folded machine and an item that left', () => {
    const eight = { machines: chips(8) };
    const three: BarFit = { short: true, machines: 3, folded: 5, away: [] };
    expect(fitBar(widths(folded(4) + 15, eight), three).machines).toBe(3);
    expect(fitBar(widths(folded(4) + 16, eight), three).machines).toBe(4);
    const away: BarFit = { ...three, away: ['updates'] };
    expect(fitBar(widths(folded(3) + 15, eight), away).away).toEqual(['updates']);
    expect(fitBar(widths(folded(3) + 16, eight), away).away).toEqual([]);
  });

  it('gives way at once when it no longer fits', () => {
    expect(fitBar(widths(FULL - 1), ALL)).toEqual(short);
  });

  it('takes a machine or an item that is new without room to spare', () => {
    // Four machines were all there was: the fifth isn't one that comes back.
    expect(fitBar(widths(FULL), { ...ALL, machines: 4 })).toEqual(ALL);
    // Updates left and is gone since: what is there now fits exactly.
    const items: BarItemId[] = ['processes', 'limits', 'stopAll'];
    const before: BarFit = { ...short, machines: 5, away: ['updates'] };
    expect(fitBar(widths(SHORT - 48, { items }), before)).toEqual(short);
  });
});

describe('a figure written out for being high', () => {
  const high = 30;

  it('folds nothing when it is the first: its room is always kept', () => {
    const calm = widths(FULL + high, { high });
    expect(fitBar(calm, null)).toEqual(ALL);
    const machines = chips(5).map((m, i) => (i === 2 ? { ...m, high, hot: true } : m));
    expect(fitBar(widths(FULL + high, { high, machines }), ALL)).toEqual(ALL);
    // Without that room the bar was short before anything was high.
    expect(fitBar(widths(FULL + high - 1, { high }), null).short).toBe(true);
  });

  it('may fold something when there are several', () => {
    const machines = chips(5, { high, hot: true });
    expect(fitBar(widths(FULL + high, { high, machines }), ALL).short).toBe(true);
    expect(fitBar(widths(FULL + 5 * high, { high, machines }), ALL)).toEqual(ALL);
  });

  it('has room on +N as soon as something is folded, whoever is high', () => {
    const calm = chips(8);
    const hot = calm.map((m, i) => (i === 7 ? { ...m, hot: true } : m));
    for (const machines of [calm, hot])
      expect(fitBar(widths(folded(4), { machines }), null)).toMatchObject({ machines: 4 });
  });

  it('counts the one on +N with those on the chips', () => {
    // Two chips high and a folded machine too: 30 + 30 + 40, where 40 was kept.
    const machines = chips(8).map((m, i) =>
      i < 2 ? { ...m, high, hot: true } : i === 7 ? { ...m, high, hot: true } : m,
    );
    expect(fitBar(widths(folded(4) + 60, { machines, high }), null).machines).toBe(4);
    expect(fitBar(widths(folded(4) + 59, { machines, high }), null).machines).toBe(3);
  });
});
