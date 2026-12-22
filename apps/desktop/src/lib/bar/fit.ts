/**
 * What gives way on the bottom bar when space runs out (bottom bar design,
 * "When space runs out"), from measured widths. In this order, and only as far
 * as needed: every item takes its short form, machines fold into "+N" down to
 * three, items leave for "⋯", machines fold down to one. Pure: `measureBar`
 * reads the widths, `BottomBar` shows the answer.
 */
import type { BarItemId } from './items';

/** What gave way comes back only with this much room to spare (px), so the bar never flips to and fro. */
export const COME_BACK_PX = 16;
/** Machines fold down to this many before any item leaves. */
export const MACHINES_KEPT = 3;

/** The items that leave for "⋯", the first to go first. Machines, Limits and Stop all work never do. */
export const LEAVING: readonly BarItemId[] = [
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
];

export type BarWidths = {
  /** Between the bar's paddings. */
  room: number;
  /** Between two neighbours; the free space is one too. */
  gap: number;
  /** What is on the bar now, the machines excepted. */
  items: readonly { id: BarItemId; full: number; short: number }[];
  /**
   * Each machine's chip: its width without the figures written out for being
   * high, the width of those, and whether it has any that is (icons and
   * figures always show them, so there `high` is 0).
   */
  machines: readonly { width: number; high: number; hot: boolean }[];
  machineGap: number;
  /** "+N" by itself, and the worst figure it can show. */
  plus: number;
  plusHigh: number;
  /** One figure written out on a chip (0 where they always are). */
  high: number;
  /** "⋯" */
  more: number;
};

export type BarFit = {
  short: boolean;
  /** How many machines have a chip of their own, and how many are in "+N". */
  machines: number;
  folded: number;
  /** The items in "⋯", in the order they left. */
  away: readonly BarItemId[];
};

/** Every arrangement in the order they are tried, the most shown first. */
const levels = (w: BarWidths): BarFit[] => {
  const total = w.machines.length;
  const with_ = (short: boolean, machines: number, away: readonly BarItemId[]): BarFit => ({
    short,
    machines,
    folded: total - machines,
    away,
  });
  const out = [with_(false, total, []), with_(true, total, [])];
  for (let n = total - 1; n >= MACHINES_KEPT; n--) out.push(with_(true, n, []));
  const kept = Math.min(total, MACHINES_KEPT);
  const leaving = LEAVING.filter((id) => w.items.some((i) => i.id === id));
  leaving.forEach((_, i) => out.push(with_(true, kept, leaving.slice(0, i + 1))));
  for (let n = kept - 1; n >= 1; n--) out.push(with_(true, n, leaving));
  return out;
};

const sum = (ns: readonly number[]): number => ns.reduce((a, b) => a + b, 0);

const machinesWidth = (w: BarWidths, fit: BarFit): number => {
  if (w.machines.length === 0) return 0;
  const shown = w.machines.slice(0, fit.machines);
  const hidden = w.machines.slice(fit.machines);
  // One high figure always has its room, shown or not: the first to come folds nothing.
  const one = hidden.length > 0 ? Math.max(w.high, w.plusHigh) : w.high;
  const high = sum(shown.map((m) => m.high)) + (hidden.some((m) => m.hot) ? w.plusHigh : 0);
  return (
    sum(shown.map((m) => m.width)) +
    w.machineGap * (shown.length - 1) +
    (hidden.length > 0 ? w.machineGap + w.plus : 0) +
    Math.max(one, high)
  );
};

const width = (w: BarWidths, fit: BarFit): number => {
  const items = w.items.filter((i) => !fit.away.includes(i.id));
  const parts = [
    ...items.map((i) => (fit.short ? i.short : i.full)),
    ...(w.machines.length > 0 ? [machinesWidth(w, fit)] : []),
    ...(fit.away.length > 0 ? [w.more] : []),
  ];
  // The free space is an element of its own: one more gap than between the parts.
  return sum(parts) + w.gap * parts.length;
};

/** `next` shows something that had given way in `before` (one that is new doesn't come back). */
const bringsBack = (w: BarWidths, before: BarFit, next: BarFit): boolean =>
  (before.short && !next.short) ||
  (before.folded > 0 && next.machines > before.machines) ||
  before.away.some((id) => w.items.some((i) => i.id === id) && !next.away.includes(id));

/** What the bar shows in `w.room`; `before`: what it shows now (null: nothing yet). */
export const fitBar = (w: BarWidths, before: BarFit | null): BarFit => {
  const all = levels(w);
  return (
    all.find(
      (fit) => width(w, fit) <= w.room - (before && bringsBack(w, before, fit) ? COME_BACK_PX : 0),
    ) ?? all.at(-1)!
  );
};
