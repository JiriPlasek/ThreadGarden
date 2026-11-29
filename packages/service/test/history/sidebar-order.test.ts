import { describe, expect, it } from 'vitest';
import type { ExternalSession } from '../../src/external/poller.js';
import { externalSortTimes } from '../../src/external/sort-times.js';
import { Catalog, type ListOrder, type LiveChat } from '../../src/history/catalog.js';
import { openDb } from '../../src/history/db.js';

/** Chats a (100), b (200), c (300), each in its own project. */
const setup = (more: [string, number][] = []) => {
  const db = openDb(':memory:');
  let live: LiveChat[] = [];
  let externals: ExternalSession[] = [];
  for (const [id, at] of [['a', 100], ['b', 200], ['c', 300], ...more] as const) {
    db.upsertProject({ projectId: id, path: '/' + id, displayName: id });
    db.upsertSession({ sessionId: id, cwd: '/' + id, summary: 'find ' + id, lastModified: at }, id);
  }
  const catalog = new Catalog({
    db,
    live: { list: () => live },
    externals: () => externals,
    platform: 'linux',
    gitCommonDir: () => null,
  });
  const ids = (query?: string, order: ListOrder = 'stable') =>
    catalog.list({ kind: 'active' }, query, 20, undefined, order).items.map((s) => s.sessionId);
  /** Every page of Active, `limit` at a time, with `between` run before each later page. */
  const pages = (limit: number, between: (n: number) => void = () => {}, query?: string) => {
    const out: string[] = [];
    let cursor: string | undefined;
    let n = 0;
    do {
      if (n > 0) between(n);
      const page = catalog.list({ kind: 'active' }, query, limit, cursor);
      out.push(...page.items.map((s) => s.sessionId));
      cursor = page.nextCursor;
      n++;
    } while (cursor && n < 50);
    return out;
  };
  const projects = () => catalog.projects().map((p) => p.projectId);
  return {
    db,
    catalog,
    ids,
    pages,
    projects,
    setLive: (next: LiveChat[]) => (live = next),
    setExternals: (next: ExternalSession[]) => (externals = next),
  };
};

const lc = (sessionId: string, status: LiveChat['status'], over: Partial<LiveChat> = {}) => ({
  sessionId,
  cwd: '/' + sessionId,
  status,
  live: true,
  ...over,
});

describe('stable sidebar order', () => {
  it('keeps chats and projects in place through streamed output and status changes', () => {
    const t = setup();
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    t.setLive([lc('a', 'working', { lastActivity: 900 })]);
    t.db.upsertSession({ sessionId: 'a', cwd: '/a', summary: 'find a', lastModified: 900 }, 'a');
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    expect(t.projects()).toEqual(['c', 'b', 'a']);
    // The row still shows the real activity; only the order ignores it.
    expect(t.catalog.summary('a')).toMatchObject({ lastActivity: 900, sortAt: 100 });
    t.setLive([lc('a', 'needsYou'), lc('b', 'idle', { lastActivity: 1000 })]);
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    expect(t.ids('find')).toEqual(['c', 'b', 'a']);
  });

  it('moves a chat on a user message or a handoff, and seeing or answering leaves it there', () => {
    const t = setup();
    t.db.raiseSortAt('a', 400); // a user message
    expect(t.ids()).toEqual(['a', 'c', 'b']);
    t.db.setTurnEnded('b', 500); // "Your turn"
    expect(t.ids()).toEqual(['b', 'a', 'c']);
    expect(t.projects()).toEqual(['b', 'a', 'c']);
    t.db.markSeen('b', 510); // opened: it does not drop back under the pointer
    expect(t.ids()).toEqual(['b', 'a', 'c']);
    t.db.raiseSortAt('c', 600); // a permission request
    t.setLive([lc('c', 'needsYou')]);
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    t.setLive([lc('c', 'working')]); // answered
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    expect(t.catalog.summary('c')?.sortAt).toBe(600);
  });

  it('lists an indexed live chat at its own place and merges one not indexed yet by its key', () => {
    const t = setup([
      ['d', 400],
      ['e', 500],
    ]);
    t.db.raiseSortAt('new', 350); // sent its first message; no transcript indexed yet
    t.setLive([lc('b', 'working'), lc('new', 'working', { cwd: '/a' })]);
    expect(t.ids()).toEqual(['e', 'd', 'new', 'c', 'b', 'a']);
    expect(t.pages(2)).toEqual(['e', 'd', 'new', 'c', 'b', 'a']);
    expect(t.pages(4)).toEqual(['e', 'd', 'new', 'c', 'b', 'a']);
    // Its own project lists it too, by the same key.
    const projectId = t.catalog.summary('new')!.projectId;
    t.db.upsertSession({ sessionId: 'f', cwd: '/a', summary: 'f', lastModified: 300 }, projectId);
    const inA = t.catalog.list({ kind: 'project', projectId }, undefined, 20);
    expect(inA.items.map((s) => s.sessionId)).toEqual(['new', 'f']);
    expect(t.projects()[0]).toBe('e');
  });

  it('pages without repeats or gaps while statuses change and live chats end between pages', () => {
    const t = setup([
      ['d', 400],
      ['e', 500],
    ]);
    t.db.raiseSortAt('new', 250);
    t.setLive([lc('d', 'working'), lc('new', 'idle', { cwd: '/a' })]);
    const statuses: LiveChat[][] = [
      [lc('d', 'needsYou'), lc('new', 'working', { cwd: '/a' }), lc('a', 'idle')],
      [lc('new', 'paused', { live: false, cwd: '/a' })],
      [],
    ];
    expect(t.pages(2, (n) => t.setLive(statuses[n - 1] ?? []))).toEqual([
      'e',
      'd',
      'c',
      'new',
      'b',
      'a',
    ]);
  });

  it('never repeats a chat that moves up between pages (it shows on the next reload)', () => {
    const t = setup([
      ['d', 400],
      ['e', 500],
    ]);
    const seen = t.pages(2, (n) => {
      if (n === 1) t.db.raiseSortAt('e', 1000); // already shown
      if (n === 2) t.db.raiseSortAt('a', 1001); // not shown yet: now above the cursor
    });
    expect(seen).toEqual(['e', 'd', 'c', 'b']);
    expect(t.ids()).toEqual(['a', 'e', 'd', 'c', 'b']);
  });

  it('pages a query by the same key', () => {
    const t = setup([
      ['d', 400],
      ['e', 500],
    ]);
    t.db.raiseSortAt('b', 900);
    t.db.setCustomTitle('d', 'other');
    expect(t.pages(2, undefined, 'find')).toEqual(['b', 'e', 'c', 'a']);
  });

  it("refuses another list's cursor instead of sending page one again", () => {
    const t = setup();
    const list = t.catalog.list({ kind: 'active' }, undefined, 1);
    const query = t.catalog.list({ kind: 'active' }, 'find', 1);
    const status = t.catalog.list({ kind: 'active' }, undefined, 1, undefined, 'status');
    expect(status.nextCursor).toBeDefined();
    for (const [cursor, q] of [
      [query.nextCursor, undefined],
      [list.nextCursor, 'find'],
      [status.nextCursor, undefined],
      ['sd:garbage', undefined],
    ] as const) {
      expect(() => t.catalog.list({ kind: 'active' }, q, 1, cursor)).toThrow(
        expect.objectContaining({ code: 'INVALID_PARAMS' }),
      );
    }
    expect(t.catalog.list({ kind: 'active' }, undefined, 1, list.nextCursor).items).toHaveLength(1);
  });

  it('keeps the status-first order for callers that do not ask for the stable one', () => {
    const t = setup();
    t.db.raiseSortAt('a', 400);
    t.setLive([lc('b', 'needsYou'), lc('c', 'working')]);
    expect(t.ids(undefined, 'status')).toEqual(['b', 'c', 'a']);
    expect(t.ids(undefined, 'stable')).toEqual(['a', 'c', 'b']);
  });

  it('moves a chat resumed in a terminal at once, before its transcript is read again', () => {
    const t = setup();
    let now = 5000;
    const sortExternals = externalSortTimes(
      (id, at) => t.db.raiseSortAt(id, at),
      () => now,
    );
    const ext = (status: string): ExternalSession => ({
      sessionId: 'a',
      cwd: '/a',
      kind: 'interactive',
      startedAt: 50,
      status,
      pid: 1,
      raw: {},
    });
    // Found at start-up, already running: from when its process started, no jump.
    t.setExternals([ext('busy')]);
    expect(sortExternals([ext('busy')])).toBe(false);
    expect(t.ids()).toEqual(['c', 'b', 'a']);
    // Its turn ends (a handoff), then the user writes in the terminal: idle → busy.
    expect(sortExternals([ext('idle')])).toBe(true);
    expect(t.ids()).toEqual(['a', 'c', 'b']);
    now = 6000;
    t.setExternals([ext('busy')]);
    expect(sortExternals([ext('busy')])).toBe(true);
    expect(t.ids()).toEqual(['a', 'c', 'b']);
    expect(t.catalog.summary('a')).toMatchObject({ status: 'working', sortAt: 6000 });
    // It hands over (a question), then the user answers: only the handoff moves it.
    now = 7000;
    expect(sortExternals([ext('waiting')])).toBe(true);
    now = 8000;
    expect(sortExternals([ext('busy')])).toBe(false);
    expect(t.catalog.summary('a')?.sortAt).toBe(7000);
    // Asked, answered and done between two readings: the turn's end is a handoff.
    now = 9000;
    expect(sortExternals([ext('waiting')])).toBe(true);
    now = 9500;
    expect(sortExternals([ext('idle')])).toBe(true);
    expect(t.catalog.summary('a')?.sortAt).toBe(9500);
  });
});
