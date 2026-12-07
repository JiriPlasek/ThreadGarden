import { describe, expect, it } from 'vitest';
import {
  GROUPS_MAX,
  LayoutState,
  checkedLayout,
  groupsOf,
  minSize,
  storedLayout,
  type Layout,
} from '../../src/lib/state/layout.svelte';

/** Editor groups (editor groups spec §1): the split tree both tab levels share. */

type Tab = { id: string };
const t = (id: string): Tab => ({ id });

/** A layout's shape, for comparing: groups as their tab ids (`*` marks the active one). */
const shape = (l: Layout<Tab>): unknown =>
  l.kind === 'group'
    ? l.tabs.map((x) => (x.id === l.active ? `*${x.id}` : x.id)).join(' ')
    : { [l.dir]: l.children.map(shape) };

const sizesOf = (l: Layout<Tab>): number[] => (l.kind === 'split' ? l.sizes : []);

const withTabs = (...ids: string[]): LayoutState<Tab> => {
  const s = new LayoutState<Tab>();
  ids.forEach((id) => s.open(t(id)));
  return s;
};

const groupWith = (s: LayoutState<Tab>, id: string): string => s.groupOf(id)!;

describe('opening and closing', () => {
  it('opens into the focused group, focusing a tab that is already open wherever it is', () => {
    const s = withTabs('a', 'b');
    expect(shape(s.root)).toBe('a *b');
    s.split('b', groupWith(s, 'b'), 'right');
    expect(shape(s.root)).toEqual({ row: ['*a', '*b'] });
    // The new group took the focus: a new tab opens there.
    s.open(t('c'));
    expect(shape(s.root)).toEqual({ row: ['*a', 'b *c'] });
    // `a` is open in the left group: it comes forward there, and that group takes the focus.
    s.open(t('a'));
    expect(s.focused).toBe(groupWith(s, 'a'));
    expect(s.active).toBe('a');
    expect(s.tabs.map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('opens into a named group, or at an index', () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'b'), 'right');
    const left = groupWith(s, 'a');
    s.open(t('c'), { group: left, index: 0 });
    expect(shape(s.root)).toEqual({ row: ['*c a', '*b'] });
    expect(s.focused).toBe(left);
  });

  it('closing the active tab shows its neighbour to the right, else to the left', () => {
    const s = withTabs('a', 'b', 'c');
    s.activate('b');
    s.close(['b']);
    expect(shape(s.root)).toBe('a *c');
    s.close(['c']);
    expect(shape(s.root)).toBe('*a');
    s.close(['a']);
    expect(shape(s.root)).toBe('');
    expect(s.active).toBeNull();
  });

  it('a group losing its last tab closes; a split left with one child becomes that child', () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'b'), 'right');
    s.close(['b']);
    expect(shape(s.root)).toBe('*a');
    expect(s.root.kind).toBe('group');
    expect(s.focused).toBe(s.root.id);
  });

  it("a closed group's room goes to the group before it (the first's to the next)", () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'right');
    expect(shape(s.root)).toEqual({ row: ['*a', '*b', '*c'] });
    s.resize(s.root.id, [0.5, 0.3, 0.2]);
    s.close(['b']);
    expect(sizesOf(s.root)).toEqual([0.8, 0.2]);
    s.close(['a']);
    expect(shape(s.root)).toBe('*c');
  });

  it('a closed focused group gives the focus to the group focused before it', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'right');
    s.focus(groupWith(s, 'a'));
    s.focus(groupWith(s, 'c'));
    s.close(['c']);
    expect(s.focused).toBe(groupWith(s, 'a'));
  });
});

describe('moving and splitting', () => {
  it('moves a tab to another group at an index; that group takes the focus', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('c', groupWith(s, 'c'), 'right');
    s.move('a', { group: groupWith(s, 'c'), index: 0 });
    expect(shape(s.root)).toEqual({ row: ['*b', '*a c'] });
    expect(s.focused).toBe(groupWith(s, 'a'));
    // Within its group: a reorder.
    s.move('a', { group: groupWith(s, 'a'), index: 2 });
    expect(shape(s.root)).toEqual({ row: ['*b', 'c *a'] });
  });

  it('moving the last tab out of a group closes the group', () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'b'), 'right');
    s.move('b', { group: groupWith(s, 'a') });
    expect(shape(s.root)).toBe('a *b');
  });

  it('splits on every edge: rows for left and right, columns for top and bottom', () => {
    const s = withTabs('a', 'b', 'c', 'd');
    s.split('d', groupWith(s, 'a'), 'bottom');
    expect(shape(s.root)).toEqual({ column: ['a b *c', '*d'] });
    s.split('c', groupWith(s, 'a'), 'left');
    expect(shape(s.root)).toEqual({ column: [{ row: ['*c', 'a *b'] }, '*d'] });
    s.split('b', groupWith(s, 'd'), 'top');
    expect(shape(s.root)).toEqual({ column: [{ row: ['*c', '*a'] }, '*b', '*d'] });
  });

  it('a split beside a same-direction neighbour joins its parent instead of nesting', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'right');
    expect(shape(s.root)).toEqual({ row: ['*a', '*b', '*c'] });
    // The split group's room is halved between it and the new one.
    expect(sizesOf(s.root)).toEqual([0.5, 0.25, 0.25]);
  });

  it("the group's only tab can't split off its own group; the move does nothing", () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'b'), 'right');
    const before = s.root;
    expect(s.canSplit('b', groupWith(s, 'b'), 'left')).toBe(false);
    expect(s.split('b', groupWith(s, 'b'), 'left')).toBe(false);
    expect(s.root).toBe(before);
    // Onto another group's edge it can: its own group goes and a new one comes.
    expect(s.split('b', groupWith(s, 'a'), 'left')).toBe(true);
    expect(shape(s.root)).toEqual({ row: ['*b', '*a'] });
  });

  it(`never more than ${GROUPS_MAX} groups; a move that frees a group still splits`, () => {
    const s = withTabs('a', 'b', 'c', 'd', 'e');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'right');
    s.split('d', groupWith(s, 'c'), 'bottom');
    expect(s.groups).toHaveLength(4);
    expect(s.canSplit('e', groupWith(s, 'a'), 'top')).toBe(false);
    expect(s.split('e', groupWith(s, 'a'), 'top')).toBe(false);
    expect(s.groups).toHaveLength(4);
    // `d` is alone in its group: moving it frees that group.
    expect(s.split('d', groupWith(s, 'a'), 'top')).toBe(true);
    expect(s.groups).toHaveLength(4);
  });

  it('moves the active tab to the next group, making one on the right at the end', () => {
    const s = withTabs('a', 'b', 'c');
    expect(s.moveToNeighbour(1)).toBe(true);
    expect(shape(s.root)).toEqual({ row: ['a *b', '*c'] });
    s.focus(groupWith(s, 'a'));
    s.moveToNeighbour(1);
    expect(shape(s.root)).toEqual({ row: ['*a', 'c *b'] });
    s.moveToNeighbour(-1);
    expect(shape(s.root)).toEqual({ row: ['a *b', '*c'] });
    // The first group has none before it.
    expect(s.moveToNeighbour(-1)).toBe(false);
    // A group's only tab has nowhere new to go.
    s.focus(groupWith(s, 'c'));
    expect(s.moveToNeighbour(1)).toBe(false);
  });

  it('focuses group n in reading order', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'a'), 'bottom');
    expect(groupsOf(s.root).map((g) => g.active)).toEqual(['a', 'c', 'b']);
    expect(s.focusNth(2)).toBe(true);
    expect(s.active).toBe('c');
    expect(s.focusNth(4)).toBe(false);
    expect(s.active).toBe('c');
  });

  it('resizes and equalises a split; bad sizes are ignored', () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'a'), 'right');
    s.resize(s.root.id, [3, 1]);
    expect(sizesOf(s.root)).toEqual([0.75, 0.25]);
    s.resize(s.root.id, [1, -1]);
    s.resize(s.root.id, [1]);
    expect(sizesOf(s.root)).toEqual([0.75, 0.25]);
    s.equalise(s.root.id);
    expect(sizesOf(s.root)).toEqual([0.5, 0.5]);
  });

  it('replaces a tab in place (a chat that moved machine)', () => {
    const s = withTabs('a', 'b');
    s.split('b', groupWith(s, 'a'), 'right');
    s.replace('b', t('z'));
    expect(shape(s.root)).toEqual({ row: ['*a', '*z'] });
  });

  it('knows the group most recently focused that a test accepts', () => {
    const s = withTabs('chat', 'x', 'y');
    s.split('x', groupWith(s, 'chat'), 'right');
    s.split('y', groupWith(s, 'x'), 'bottom');
    s.focus(groupWith(s, 'x'));
    s.focus(groupWith(s, 'chat'));
    expect(s.recentGroup((g) => g.id !== groupWith(s, 'chat'))).toBe(groupWith(s, 'x'));
  });
});

describe('min sizes', () => {
  it('adds widths along a row and takes the largest across a column', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'bottom');
    expect(minSize(s.root, 'width')).toBe(560);
    expect(minSize(s.root, 'height')).toBe(320);
  });
});

describe('restoring a stored layout (Review Focus 2)', () => {
  const known = new Set(['a', 'b', 'c', 'd', 'e', 'f']);
  const tabOf = (id: string): Tab | null => (known.has(id) ? t(id) : null);

  it('round-trips through what is stored', () => {
    const s = withTabs('a', 'b', 'c');
    s.split('b', groupWith(s, 'a'), 'right');
    s.split('c', groupWith(s, 'b'), 'bottom');
    s.resize(s.root.id, [0.7, 0.3]);
    const stored = JSON.parse(JSON.stringify(storedLayout(s.root)));
    const back = checkedLayout(stored, tabOf)!;
    expect(shape(back)).toEqual(shape(s.root));
    expect(sizesOf(back)).toEqual([0.7, 0.3]);
    expect(groupsOf(back).map((g) => g.id)).toEqual(groupsOf(s.root).map((g) => g.id));
  });

  it('drops unknown and repeated tabs and empty groups, never leaving a blank pane', () => {
    const back = checkedLayout(
      {
        kind: 'split',
        id: 's',
        dir: 'row',
        sizes: [1, 1, 1],
        children: [
          { kind: 'group', id: 'g1', tabs: ['a', 'gone'], active: 'gone' },
          { kind: 'group', id: 'g2', tabs: [], active: '' },
          { kind: 'group', id: 'g3', tabs: ['a', 'zzz'], active: 'a' },
        ],
      },
      tabOf,
    )!;
    expect(shape(back)).toBe('*a');
  });

  it('keeps at most four groups: the tabs of any more join the fourth', () => {
    const groups = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({
      kind: 'group',
      id: `g${i}`,
      tabs: [id],
      active: id,
    }));
    const back = checkedLayout(
      { kind: 'split', id: 's', dir: 'row', sizes: [1, 1, 1, 1, 1], children: groups },
      tabOf,
    )!;
    expect(shape(back)).toEqual({ row: ['*a', '*b', '*c', '*d e'] });
    expect(sizesOf(back).reduce((x, y) => x + y, 0)).toBeCloseTo(1);
  });

  it('flattens nesting, collapses lone children, mends sizes, directions and ids', () => {
    const back = checkedLayout(
      {
        kind: 'split',
        dir: 'row',
        sizes: ['x'],
        children: [
          {
            kind: 'split',
            id: 'in',
            dir: 'row',
            sizes: [1, 3],
            children: [
              { kind: 'group', id: 'same', tabs: ['a'], active: 'a' },
              { kind: 'group', id: 'same', tabs: ['b'], active: 'b' },
            ],
          },
          {
            kind: 'split',
            id: 'lone',
            dir: 'sideways',
            sizes: [1],
            children: [{ kind: 'group', id: 7, tabs: ['c'], active: 'c' }],
          },
        ],
      },
      tabOf,
    )!;
    expect(shape(back)).toEqual({ row: ['*a', '*b', '*c'] });
    const ids = groupsOf(back).map((g) => g.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => typeof id === 'string' && id !== '')).toBe(true);
    expect(sizesOf(back).reduce((x, y) => x + y, 0)).toBeCloseTo(1);
  });

  it('is null for anything that holds no tab', () => {
    expect(checkedLayout(null, tabOf)).toBeNull();
    expect(checkedLayout('x', tabOf)).toBeNull();
    expect(
      checkedLayout({ kind: 'group', id: 'g', tabs: ['zzz'], active: 'zzz' }, tabOf),
    ).toBeNull();
    // Too deep to be ours: not walked.
    let deep: unknown = { kind: 'group', id: 'g', tabs: ['a'], active: 'a' };
    for (let i = 0; i < 50; i++)
      deep = {
        kind: 'split',
        id: `s${i}`,
        dir: i % 2 ? 'row' : 'column',
        sizes: [1],
        children: [deep],
      };
    expect(checkedLayout(deep, tabOf)).toBeNull();
  });

  it('restores into a state with the stored focus, else the first group', () => {
    const s = new LayoutState<Tab>();
    const root = checkedLayout(
      {
        kind: 'split',
        id: 's',
        dir: 'row',
        sizes: [1, 1],
        children: [
          { kind: 'group', id: 'g1', tabs: ['a'], active: 'a' },
          { kind: 'group', id: 'g2', tabs: ['b'], active: 'b' },
        ],
      },
      tabOf,
    )!;
    s.set(root, 'g2');
    expect(s.active).toBe('b');
    s.set(root, 'nope');
    expect(s.active).toBe('a');
    // New groups never take a stored id.
    s.split('a', 'g2', 'bottom');
    expect(new Set(s.groups.map((g) => g.id)).size).toBe(2);
  });
});
