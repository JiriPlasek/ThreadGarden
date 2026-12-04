/**
 * Editor groups (editor groups spec §1): a tree of splits whose leaves are
 * groups of tabs, shared by both tab levels (the chat tabs in the main pane,
 * and each chat's own Chat, file and diff tabs). A tab exists once per level
 * and moves between groups, never copied. One group per level has the focus.
 *
 * The tree is immutable: every change makes a new root (`$state.raw`), so a
 * view re-renders from the root and nothing mutates under it.
 */
import type { DropTarget } from '../layout/tab-drag.svelte';

export type Dir = 'row' | 'column';
export type Edge = 'left' | 'right' | 'top' | 'bottom';
export type Group<T> = { kind: 'group'; id: string; tabs: T[]; active: string };
export type Split<T> = {
  kind: 'split';
  id: string;
  dir: Dir;
  children: Layout<T>[];
  /** Each child's share of the split (fractions summing to 1). */
  sizes: number[];
};
export type Layout<T> = Group<T> | Split<T>;

/** At most this many groups per level. */
export const GROUPS_MAX = 4;
/** No group is smaller than this; with less room a level shows only its focused group. */
export const GROUP_MIN_PX = { width: 280, height: 160 } as const;
/** Deeper stored trees are not ours (four groups nest four deep at most). */
const STORED_DEPTH_MAX = 12;

const dirOf = (edge: Edge): Dir => (edge === 'left' || edge === 'right' ? 'row' : 'column');
const before = (edge: Edge): boolean => edge === 'left' || edge === 'top';

/** `sizes` as fractions summing to 1, or null unless they are `count` positive numbers. */
export const fractions = (sizes: readonly unknown[], count: number): number[] | null => {
  if (sizes.length !== count || count === 0) return null;
  if (!sizes.every((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0))
    return null;
  const sum = sizes.reduce((s, x) => s + x, 0);
  return sizes.map((x) => x / sum);
};

export const equalShares = (count: number): number[] =>
  Array.from({ length: count }, () => 1 / count);

/** The groups in reading order (left to right, top to bottom). */
export const groupsOf = <T>(l: Layout<T>): Group<T>[] =>
  l.kind === 'group' ? [l] : l.children.flatMap((c) => groupsOf(c));

/** The node with this id, if any. */
export const nodeOf = <T>(l: Layout<T>, id: string): Layout<T> | null => {
  if (l.id === id) return l;
  if (l.kind === 'group') return null;
  for (const c of l.children) {
    const found = nodeOf(c, id);
    if (found) return found;
  }
  return null;
};

/** The least room a node needs along `axis`: rows add widths, columns add heights. */
export const minSize = <T>(l: Layout<T>, axis: 'width' | 'height'): number => {
  if (l.kind === 'group') return GROUP_MIN_PX[axis];
  const mins = l.children.map((c) => minSize(c, axis));
  const along = (l.dir === 'row') === (axis === 'width');
  return along ? mins.reduce((s, x) => s + x, 0) : Math.max(...mins);
};

/** `l` with each node passed through `f` bottom-up (a node `f` drops is null). */
const mapTree = <T>(l: Layout<T>, f: (node: Layout<T>) => Layout<T> | null): Layout<T> | null => {
  if (l.kind === 'group') return f(l);
  const next = l.children.map((c) => mapTree(c, f));
  if (next.every((c, i) => c === l.children[i])) return f(l);
  // A gone child's room goes to the kept one before it (the first's to the next kept).
  const sizes = [...l.sizes];
  next.forEach((c, i) => {
    if (c) return;
    let to = i - 1;
    while (to >= 0 && !next[to]) to--;
    if (to < 0) to = next.findIndex((x, j) => j > i && x);
    if (to >= 0) sizes[to]! += sizes[i]!;
  });
  const children = next.filter((c): c is Layout<T> => c !== null);
  const kept = sizes.filter((_, i) => next[i]);
  return f({
    ...l,
    children,
    sizes: fractions(kept, kept.length) ?? equalShares(children.length),
  });
};

/**
 * `l` made regular: no empty groups (but a lone root group may be empty), no
 * split with fewer than two children, no split directly inside one of its
 * own direction (its children join the parent, sharing its room).
 */
export const normalized = <T>(l: Layout<T>): Layout<T> => {
  const tidy = (node: Layout<T>): Layout<T> | null => {
    if (node.kind === 'group') return node.tabs.length > 0 ? node : null;
    if (node.children.length === 0) return null;
    if (node.children.length === 1) return node.children[0]!;
    if (!node.children.some((c) => c.kind === 'split' && c.dir === node.dir)) return node;
    const children: Layout<T>[] = [];
    const sizes: number[] = [];
    node.children.forEach((c, i) => {
      const share = node.sizes[i]!;
      if (c.kind === 'split' && c.dir === node.dir) {
        children.push(...c.children);
        sizes.push(...c.sizes.map((x) => x * share));
      } else {
        children.push(c);
        sizes.push(share);
      }
    });
    return { ...node, children, sizes };
  };
  const out = mapTree(l, tidy);
  if (out) return out;
  // Nothing left: one empty group (the first group's id, so the focus can stay).
  const first = groupsOf(l)[0];
  return { kind: 'group', id: first?.id ?? 'g1', tabs: [], active: '' };
};

/** A layout as stored: tabs by id. */
export type StoredLayout =
  | { kind: 'group'; id: string; tabs: string[]; active: string }
  | { kind: 'split'; id: string; dir: Dir; children: StoredLayout[]; sizes: number[] };

/** What is stored of a layout (`keep`: which tabs; the others are left out). */
export const storedLayout = <T extends { id: string }>(
  l: Layout<T>,
  keep: (tab: T) => boolean = () => true,
  /** A group's active tab as stored when that one is left out ('': its first). */
  instead: (g: Group<T>) => string = () => '',
): StoredLayout => {
  if (l.kind === 'split') {
    return {
      kind: 'split',
      id: l.id,
      dir: l.dir,
      children: l.children.map((c) => storedLayout(c, keep, instead)),
      sizes: [...l.sizes],
    };
  }
  const tabs = l.tabs.filter(keep).map((x) => x.id);
  return { kind: 'group', id: l.id, tabs, active: tabs.includes(l.active) ? l.active : instead(l) };
};

/**
 * A stored layout made valid (Review Focus 2), or null when it holds no tab:
 * unknown tabs (`tabOf` null) and repeated ones go (a tab exists once),
 * empty groups go, nesting is mended (see `normalized`), bad sizes become
 * equal, missing or repeated ids are made, and groups past the fourth give
 * their tabs to the fourth (no tab is lost).
 */
export const checkedLayout = <T extends { id: string }>(
  raw: unknown,
  tabOf: (id: string) => T | null,
): Layout<T> | null => {
  const seen = new Set<string>();
  const ids = new Set<string>();
  let made = 0;
  const idOf = (v: unknown, prefix: string): string => {
    let id = typeof v === 'string' && v !== '' && !ids.has(v) ? v : '';
    while (id === '') {
      const next = `${prefix}${++made}`;
      if (!ids.has(next)) id = next;
    }
    ids.add(id);
    return id;
  };
  let tooDeep = false;
  const walk = (v: unknown, depth: number): Layout<T> | null => {
    if (depth > STORED_DEPTH_MAX) {
      tooDeep = true;
      return null;
    }
    if (!v || typeof v !== 'object') return null;
    const r = v as Record<string, unknown>;
    if (r.kind === 'group') {
      const tabs: T[] = [];
      for (const x of Array.isArray(r.tabs) ? r.tabs : []) {
        if (typeof x !== 'string' || seen.has(x)) continue;
        const tab = tabOf(x);
        if (!tab || seen.has(tab.id)) continue;
        seen.add(tab.id);
        tabs.push(tab);
      }
      if (tabs.length === 0) return null;
      // The stored id may name the tab differently (`tabOf` maps it).
      const wanted = typeof r.active === 'string' ? (tabOf(r.active)?.id ?? null) : null;
      const active = wanted !== null && tabs.some((x) => x.id === wanted) ? wanted : tabs[0]!.id;
      return { kind: 'group', id: idOf(r.id, 'g'), tabs, active };
    }
    if (r.kind !== 'split' || !Array.isArray(r.children)) return null;
    const raws: unknown[] = r.children;
    const given = Array.isArray(r.sizes) ? fractions(r.sizes, raws.length) : null;
    const children: Layout<T>[] = [];
    const sizes: number[] = [];
    raws.forEach((c, i) => {
      const child = walk(c, depth + 1);
      if (!child) return;
      children.push(child);
      sizes.push(given?.[i] ?? 1);
    });
    if (children.length === 0) return null;
    return {
      kind: 'split',
      id: idOf(r.id, 's'),
      dir: r.dir === 'column' ? 'column' : 'row',
      children,
      sizes: fractions(sizes, sizes.length)!,
    };
  };
  const root = walk(raw, 0);
  if (!root || tooDeep) return null;
  let l = normalized(root);
  const groups = groupsOf(l);
  if (groups.length > GROUPS_MAX) {
    const last = groups[GROUPS_MAX - 1]!;
    const extra = groups.slice(GROUPS_MAX);
    const moved = extra.flatMap((g) => g.tabs);
    const gone = new Set(extra.map((g) => g.id));
    l = normalized(
      mapTree(l, (n) =>
        n.kind !== 'group'
          ? n
          : gone.has(n.id)
            ? null
            : n.id === last.id
              ? { ...n, tabs: [...n.tabs, ...moved] }
              : n,
      )!,
    );
  }
  return l;
};

export type LayoutOptions<T> = {
  /** Heard after every change (`persist` false: not worth saving, e.g. only the focus moved). */
  onChange?: (persist: boolean) => void;
  /** A first tab every new layout holds (a chat's own Chat tab). */
  initial?: T;
};

/**
 * One level's groups: the tree, the focused group, and the operations both
 * levels use. Tabs are kept whole (`T`), identified by `id`.
 */
export class LayoutState<T extends { id: string }> {
  root = $state.raw<Layout<T>>({ kind: 'group', id: 'g1', tabs: [], active: '' });
  /** The focused group's id. */
  focused = $state('g1');
  /**
   * Every group has its minimum room (the view says, see `LayoutView`); when
   * not, only the focused group is on screen (the others stay mounted, hidden).
   */
  fits = $state(true);
  /**
   * Bumped to ask the focused group's view to take the keyboard focus (after
   * a key moved a tab or the focus between groups, or a drop).
   */
  focusTick = $state(0);

  /** Group ids, most recently focused first. */
  private recent: string[] = ['g1'];
  private made = 1;
  private readonly onChange: (persist: boolean) => void;

  constructor(opts: LayoutOptions<T> = {}) {
    this.onChange = opts.onChange ?? (() => {});
    if (opts.initial) {
      this.root = { kind: 'group', id: 'g1', tabs: [opts.initial], active: opts.initial.id };
    }
  }

  /** The groups in reading order. */
  get groups(): Group<T>[] {
    return groupsOf(this.root);
  }

  get focusedGroup(): Group<T> {
    const g = nodeOf(this.root, this.focused);
    return g?.kind === 'group' ? g : this.groups[0]!;
  }

  /** Every tab, group by group in reading order. */
  get tabs(): T[] {
    return this.groups.flatMap((g) => g.tabs);
  }

  /** The focused group's active tab; null when it has none. */
  get active(): string | null {
    return this.focusedGroup.active || null;
  }

  /** The groups on screen: every one, or the focused one alone while they don't fit. */
  get shownGroups(): Group<T>[] {
    return this.fits ? this.groups : [this.focusedGroup];
  }

  /** More than one group. */
  get isSplit(): boolean {
    return this.root.kind === 'split';
  }

  has = (id: string): boolean => this.groupOf(id) !== null;

  tab = (id: string): T | undefined => {
    for (const g of this.groups) {
      const found = g.tabs.find((x) => x.id === id);
      if (found) return found;
    }
    return undefined;
  };

  /** The id of the group holding tab `id`. */
  groupOf = (id: string): string | null =>
    this.groups.find((g) => g.tabs.some((x) => x.id === id))?.id ?? null;

  group = (id: string): Group<T> | undefined => this.groups.find((g) => g.id === id);

  /** The tab is the active one of its group (on screen while its group is). */
  isActiveInGroup = (id: string): boolean => this.groups.some((g) => g.active === id);

  /**
   * Opens a tab in the focused group (or `group`, at `index`; default the
   * end) and shows it (`background`: behind the group's active tab, the focus
   * where it is). A tab already open comes forward where it is.
   */
  open = (tab: T, o: { group?: string; index?: number; background?: boolean } = {}): void => {
    if (this.has(tab.id)) {
      if (!o.background) this.activate(tab.id);
      return;
    }
    const target = (o.group && this.group(o.group)) || this.focusedGroup;
    const tabs = [...target.tabs];
    tabs.splice(o.index ?? tabs.length, 0, tab);
    const active = o.background && target.active ? target.active : tab.id;
    this.update(this.withGroup(target.id, { tabs, active }));
    if (!o.background) this.setFocus(target.id);
    this.onChange(true);
  };

  /** Shows a tab in its group and focuses that group; false when it isn't open. */
  activate = (id: string): boolean => {
    const gid = this.groupOf(id);
    if (gid === null) return false;
    const g = this.group(gid)!;
    const changed = g.active !== id || this.focused !== gid;
    if (g.active !== id) this.update(this.withGroup(gid, { active: id }));
    this.setFocus(gid);
    if (changed) this.onChange(true);
    return true;
  };

  /**
   * Closes tabs. An active one gives way to its neighbour on the right, else
   * on the left; a group left empty closes (its room to its neighbour).
   */
  close = (ids: readonly string[]): void => {
    const gone = new Set(ids.filter(this.has));
    if (gone.size === 0) return;
    this.update(this.without(this.root, gone));
    this.onChange(true);
  };

  /** Moves a tab to a group (at `index`; default the end); that group takes the focus. */
  move = (id: string, to: { group: string; index?: number }): void => {
    const from = this.groupOf(id);
    const target = this.group(to.group);
    if (from === null || !target) return;
    const tab = this.tab(id)!;
    if (from === to.group) {
      const rest = target.tabs.filter((x) => x.id !== id);
      const at = Math.max(0, Math.min(to.index ?? rest.length, rest.length));
      const tabs = [...rest.slice(0, at), tab, ...rest.slice(at)];
      const same = tabs.every((x, i) => x === target.tabs[i]);
      if (!same || target.active !== id)
        this.update(this.withGroup(target.id, { tabs, active: id }));
      this.setFocus(target.id);
      this.onChange(!same || target.active !== id);
      return;
    }
    const tabs = [...target.tabs];
    tabs.splice(Math.max(0, Math.min(to.index ?? tabs.length, tabs.length)), 0, tab);
    const placed = this.withGroup(target.id, { tabs, active: id }, this.root);
    this.update(this.without(placed, new Set([id]), from));
    this.setFocus(target.id);
    this.onChange(true);
  };

  /**
   * Whether tab `id` can split off into a new group on `edge` of `group`: not
   * a group's only tab onto its own group, and never past `GROUPS_MAX`
   * groups (unless the move empties the tab's own group).
   */
  canSplit = (id: string, group: string, edge: Edge): boolean => {
    void edge;
    const from = this.groupOf(id);
    const target = this.group(group);
    if (from === null || !target) return false;
    const alone = this.group(from)!.tabs.length === 1;
    if (alone && from === group) return false;
    return this.groups.length < GROUPS_MAX || (alone && from !== group);
  };

  /**
   * Tab `id` into a new group on `edge` of `group`. Beside a neighbour of the
   * same direction it joins the parent split (halving `group`'s room);
   * otherwise `group` and the new one make a split in `group`'s place.
   */
  split = (id: string, group: string, edge: Edge): boolean => {
    if (!this.canSplit(id, group, edge)) return false;
    const tab = this.tab(id)!;
    const from = this.groupOf(id)!;
    const fresh: Group<T> = { kind: 'group', id: this.newId('g'), tabs: [tab], active: id };
    const dir = dirOf(edge);
    const first = before(edge);
    const parentOf = this.parentOf(group);
    let placed: Layout<T>;
    if (parentOf && parentOf.dir === dir) {
      placed = this.mapNode(this.root, parentOf.id, (p) => {
        if (p.kind !== 'split') return p;
        const at = p.children.findIndex((c) => c.id === group);
        const half = p.sizes[at]! / 2;
        const children = [...p.children];
        const sizes = [...p.sizes];
        children.splice(first ? at : at + 1, 0, fresh);
        sizes.splice(at, 1, half, half);
        return { ...p, children, sizes };
      });
    } else {
      placed = this.mapNode(this.root, group, (g) => ({
        kind: 'split',
        id: this.newId('s'),
        dir,
        children: first ? [fresh, g] : [g, fresh],
        sizes: [0.5, 0.5],
      }));
    }
    this.update(this.without(placed, new Set([id]), from));
    this.setFocus(fresh.id);
    this.onChange(true);
    return true;
  };

  /**
   * Moves the focused group's active tab to the previous or next group in
   * reading order (VS Code's "move editor into next group"); past the last
   * group, into a new group on its right.
   */
  moveToNeighbour = (by: -1 | 1): boolean => {
    const g = this.focusedGroup;
    if (!g.active) return false;
    const groups = this.groups;
    const next = groups[groups.findIndex((x) => x.id === g.id) + by];
    if (next) {
      this.move(g.active, { group: next.id });
      return true;
    }
    return by === 1 && this.split(g.active, g.id, 'right');
  };

  /** A dragged tab dropped (see `TabDrag`): into a group, between its tabs, or on its edge. */
  drop = (id: string, target: DropTarget): void => {
    if (target.kind === 'tabs') this.move(id, { group: target.group, index: target.index });
    else if (target.zone === 'middle') this.move(id, { group: target.group });
    else this.split(id, target.group, target.zone);
    // The dropped tab's group takes the keyboard focus, as a click in it would.
    this.requestFocus();
  };

  /** Focuses a group. */
  focus = (group: string): void => {
    if (!this.group(group) || this.focused === group) return;
    this.setFocus(group);
    this.onChange(true);
  };

  /** Focuses group `n` (1-based, reading order); false when there is none. */
  focusNth = (n: number): boolean => {
    const g = this.groups[n - 1];
    if (!g) return false;
    this.focus(g.id);
    return true;
  };

  /** A split's new sizes (made fractions; ignored unless one positive number per child). */
  resize = (splitId: string, sizes: readonly number[]): void => {
    const s = nodeOf(this.root, splitId);
    const next = s?.kind === 'split' ? fractions(sizes, s.children.length) : null;
    if (!s || s.kind !== 'split' || !next || next.every((x, i) => x === s.sizes[i])) return;
    this.update(this.mapNode(this.root, splitId, (n) => ({ ...n, sizes: next }) as Split<T>));
    this.onChange(true);
  };

  /** Every child of a split equally large. */
  equalise = (splitId: string): void => {
    const s = nodeOf(this.root, splitId);
    if (s?.kind === 'split') this.resize(splitId, equalShares(s.children.length));
  };

  /** Tab `from` becomes `to` in its place (a tab already open as `to` gives way). */
  replace = (from: string, to: T): void => {
    if (!this.has(from)) return;
    let root = this.root;
    if (from !== to.id && this.has(to.id)) root = this.without(root, new Set([to.id]));
    this.update(
      mapTree(root, (n) =>
        n.kind !== 'group' || !n.tabs.some((x) => x.id === from)
          ? n
          : {
              ...n,
              tabs: n.tabs.map((x) => (x.id === from ? to : x)),
              active: n.active === from ? to.id : n.active,
            },
      )!,
    );
    this.onChange(true);
  };

  /** The most recently focused group `test` accepts. */
  recentGroup = (test: (g: Group<T>) => boolean): string | null => {
    for (const id of this.recent) {
      const g = this.group(id);
      if (g && test(g)) return id;
    }
    return null;
  };

  /** Puts a restored tree in place (its focus `focused`, else its first group). */
  set = (root: Layout<T>, focused?: string): void => {
    this.root = normalized(root);
    const ids = this.groups.map((g) => g.id);
    this.focused = focused && ids.includes(focused) ? focused : ids[0]!;
    this.recent = [this.focused, ...ids.filter((x) => x !== this.focused)];
  };

  /** See `focusTick`. */
  requestFocus = (): void => {
    this.focusTick++;
  };

  /** See `fits`. */
  setFits = (fits: boolean): void => {
    if (this.fits === fits) return;
    this.fits = fits;
    this.onChange(false);
  };

  // ── internals ───────────────────────────────────────────────────────────

  /** Installs a new tree, keeping the focus on a group that still exists. */
  private update = (root: Layout<T>): void => {
    this.root = normalized(root);
    const ids = new Set(this.groups.map((g) => g.id));
    this.recent = this.recent.filter((x) => ids.has(x));
    for (const id of ids) if (!this.recent.includes(id)) this.recent.push(id);
    if (!ids.has(this.focused)) this.focused = this.recent[0]!;
  };

  private setFocus = (group: string): void => {
    this.focused = group;
    this.recent = [group, ...this.recent.filter((x) => x !== group)];
  };

  private newId = (prefix: string): string => {
    const taken = new Set<string>();
    const walk = (l: Layout<T>): void => {
      taken.add(l.id);
      if (l.kind === 'split') l.children.forEach(walk);
    };
    walk(this.root);
    let id = '';
    while (id === '' || taken.has(id)) id = `${prefix}${++this.made}`;
    return id;
  };

  private parentOf = (id: string, l: Layout<T> = this.root): Split<T> | null => {
    if (l.kind === 'group') return null;
    if (l.children.some((c) => c.id === id)) return l;
    for (const c of l.children) {
      const p = this.parentOf(id, c);
      if (p) return p;
    }
    return null;
  };

  private mapNode = (l: Layout<T>, id: string, f: (n: Layout<T>) => Layout<T>): Layout<T> =>
    mapTree(l, (n) => (n.id === id ? f(n) : n))!;

  private withGroup = (
    id: string,
    patch: Partial<Pick<Group<T>, 'tabs' | 'active'>>,
    root: Layout<T> = this.root,
  ): Layout<T> => this.mapNode(root, id, (g) => ({ ...g, ...patch }) as Group<T>);

  /** `l` without the tabs `gone` (only in group `only`, when given): see `close`. */
  private without = (l: Layout<T>, gone: ReadonlySet<string>, only?: string): Layout<T> =>
    mapTree(l, (n) => {
      if (n.kind !== 'group' || (only !== undefined && n.id !== only)) return n;
      if (!n.tabs.some((x) => gone.has(x.id))) return n;
      const tabs = n.tabs.filter((x) => !gone.has(x.id));
      let active = n.active;
      if (gone.has(active)) {
        const at = n.tabs.findIndex((x) => x.id === active);
        const right = n.tabs.slice(at + 1).find((x) => !gone.has(x.id));
        const left = n.tabs
          .slice(0, at)
          .reverse()
          .find((x) => !gone.has(x.id));
        active = (right ?? left)?.id ?? '';
      }
      return { ...n, tabs, active };
    }) ?? l;
}
