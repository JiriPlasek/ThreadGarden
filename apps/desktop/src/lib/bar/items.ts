/**
 * The bottom bar's items and their arrangement (bottom bar design): which
 * items there are, which list each is in, how a machine looks, and the
 * changes the user makes to that. Pure; `BottomBarState` keeps it.
 */
import { LOAD_FIGURES, type LoadFigure } from '../format/machine-usage';

/** Every item, as the design's table lists them. The names are stored: never rename one. */
export const BAR_ITEMS = [
  'machines',
  'agentCounts',
  'agents',
  'connection',
  'power',
  'git',
  'scheduled',
  'spend',
  'forecast',
  'updates',
  'processes',
  'limits',
  'stopAll',
] as const;
export type BarItemId = (typeof BAR_ITEMS)[number];

export type BarSide = 'left' | 'right';
export type BarList = BarSide | 'hidden';
export const BAR_LISTS: readonly BarList[] = ['left', 'right', 'hidden'];

/** How a machine looks: icons with percentages, or thin bars. */
export type BarLook = 'figures' | 'bars';

export type BarSetup = {
  left: readonly BarItemId[];
  right: readonly BarItemId[];
  hidden: readonly BarItemId[];
  look: BarLook;
  /** The figures shown of a machine, in `LOAD_FIGURES`' order; never none. */
  figures: readonly LoadFigure[];
};

export const BAR_LABELS: Record<BarItemId, string> = {
  machines: 'Machines',
  agentCounts: 'Agent counts',
  agents: 'Running agents',
  connection: 'Connection',
  power: 'Power',
  git: 'Git',
  scheduled: 'Scheduled messages',
  spend: 'Spend',
  forecast: 'Limit forecast',
  updates: 'Updates',
  processes: 'Processes',
  limits: 'Limits',
  stopAll: 'Stop all work',
};

export const LIST_LABELS: Record<BarList, string> = {
  left: 'Left side',
  right: 'Right side',
  hidden: 'Hidden',
};

/** What everyone starts with, and Reset brings back. */
export const BAR_AT_FIRST: BarSetup = {
  left: ['machines'],
  right: ['updates', 'processes', 'limits', 'stopAll'],
  hidden: ['agentCounts', 'agents', 'connection', 'power', 'git', 'scheduled', 'spend', 'forecast'],
  look: 'figures',
  figures: LOAD_FIGURES,
};

/** Hidden at first, and at home on the left once shown (the other hidden ones go right). */
const SHOWN_LEFT: ReadonlySet<BarItemId> = new Set([
  'agentCounts',
  'agents',
  'connection',
  'power',
]);

const isItem = (v: unknown): v is BarItemId => (BAR_ITEMS as readonly unknown[]).includes(v);

export const listOf = (s: BarSetup, item: BarItemId): BarList =>
  BAR_LISTS.find((l) => s[l].includes(item)) ?? 'hidden';

const same = (a: readonly BarItemId[], b: readonly BarItemId[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Nothing was changed: Reset has nothing to do. */
export const isAtFirst = (s: BarSetup): boolean =>
  BAR_LISTS.every((l) => same(s[l], BAR_AT_FIRST[l])) &&
  s.look === BAR_AT_FIRST.look &&
  s.figures.length === BAR_AT_FIRST.figures.length;

/**
 * `item` in `list`, just before `before` (null, or one not in that list: at the
 * end). `s` itself when it is there already.
 */
export const place = (
  s: BarSetup,
  item: BarItemId,
  list: BarList,
  before: BarItemId | null,
): BarSetup => {
  if (before === item) return s;
  const without = (l: readonly BarItemId[]): readonly BarItemId[] =>
    l.includes(item) ? l.filter((x) => x !== item) : l;
  const target = without(s[list]);
  const found = before === null ? -1 : target.indexOf(before);
  const at = found < 0 ? target.length : found;
  const next: BarSetup = {
    ...s,
    left: without(s.left),
    right: without(s.right),
    hidden: without(s.hidden),
    [list]: [...target.slice(0, at), item, ...target.slice(at)],
  };
  return BAR_LISTS.every((l) => same(next[l], s[l])) ? s : next;
};

/** A hidden item on the bar again: at the end of the side it is at home on. */
export const show = (s: BarSetup, item: BarItemId): BarSetup => {
  if (listOf(s, item) !== 'hidden') return s;
  const first = listOf(BAR_AT_FIRST, item);
  const side = first === 'hidden' ? (SHOWN_LEFT.has(item) ? 'left' : 'right') : first;
  return place(s, item, side, null);
};

/** `figure` shown or not; the last one stays. */
export const withFigure = (s: BarSetup, figure: LoadFigure, on: boolean): BarSetup => {
  if (s.figures.includes(figure) === on) return s;
  const figures = LOAD_FIGURES.filter((f) => (f === figure ? on : s.figures.includes(f)));
  return figures.length === 0 ? s : { ...s, figures };
};

/**
 * What is stored, each part checked on its own: one that can't be used is as at
 * first, an unknown item is ignored, a second mention too. An item in none of
 * the lists (a later version's, or one lost) goes where it is at first: before
 * the first item that follows it there, else to the end.
 */
export const parseSetup = (stored: unknown): BarSetup => {
  const v: Record<string, unknown> =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};
  const seen = new Set<BarItemId>();
  const read = (list: BarList): BarItemId[] => {
    const part = v[list];
    if (!Array.isArray(part)) return [];
    return part.filter((x): x is BarItemId => {
      if (!isItem(x) || seen.has(x)) return false;
      seen.add(x);
      return true;
    });
  };
  let setup: BarSetup = {
    left: read('left'),
    right: read('right'),
    hidden: read('hidden'),
    look: v.look === 'bars' ? 'bars' : 'figures',
    figures: BAR_AT_FIRST.figures,
  };
  for (const list of BAR_LISTS) {
    const order = BAR_AT_FIRST[list];
    order.forEach((item, i) => {
      if (seen.has(item)) return;
      const next = order.slice(i + 1).find((x) => setup[list].includes(x)) ?? null;
      setup = place(setup, item, list, next);
    });
  }
  if (Array.isArray(v.figures)) {
    const chosen = v.figures as unknown[];
    const figures = LOAD_FIGURES.filter((f) => chosen.includes(f));
    if (figures.length > 0) setup = { ...setup, figures };
  }
  return setup;
};
