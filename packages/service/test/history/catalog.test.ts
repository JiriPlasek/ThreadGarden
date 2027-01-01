import type { ChatSummary, Place } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { ThreadStore, type ThreadRow } from '../../src/coordinator/store.js';
import type { Worktrees } from '../../src/coordinator/worktrees.js';
import {
  Catalog,
  UNTITLED_TITLE,
  titleFor,
  type ListOrder,
  type LiveChat,
} from '../../src/history/catalog.js';
import { openDb } from '../../src/history/db.js';
import { FakeChats, FakeTrees, SOME, settle } from '../coordinator/fakes.js';

describe('titleFor', () => {
  it('follows custom → sdk title → summary → first prompt', () => {
    const all = { customTitle: 'C', sdkTitle: 'S', summary: 'U', firstPrompt: 'F' };
    expect(titleFor(all)).toBe('C');
    expect(titleFor({ ...all, customTitle: null })).toBe('S');
    expect(titleFor({ ...all, customTitle: '  ', sdkTitle: undefined })).toBe('U');
    expect(titleFor({ firstPrompt: 'F' })).toBe('F');
  });

  it('truncates the first prompt to 80 chars', () => {
    expect(titleFor({ firstPrompt: 'x'.repeat(200) })).toHaveLength(80);
    expect(titleFor({ firstPrompt: 'a\n\n  b' })).toBe('a b');
  });

  it('truncates every non-custom title but not a custom one', () => {
    const long = 'w '.repeat(100);
    expect(titleFor({ summary: long }).length).toBeLessThanOrEqual(80);
    expect(titleFor({ sdkTitle: long }).length).toBeLessThanOrEqual(80);
    expect(titleFor({ customTitle: long })).toBe(long.trim());
  });

  it('never returns empty', () => {
    expect(titleFor({})).not.toBe('');
    expect(titleFor({})).toBe(UNTITLED_TITLE);
  });

  // ── v1.2 C1: chat titles ──

  it('v1.2: custom → generated → Claude Code title/summary → provisional → first prompt', () => {
    const all = {
      customTitle: 'Custom',
      generatedTitle: 'Generated',
      sdkTitle: 'Sdk',
      summary: 'Summary',
      autoTitle: 'Provisional',
      firstPrompt: 'First prompt',
    };
    expect(titleFor(all)).toBe('Custom');
    expect(titleFor({ ...all, customTitle: null })).toBe('Generated');
    expect(titleFor({ ...all, customTitle: null, generatedTitle: ' ' })).toBe('Sdk');
    const noTitles = { ...all, customTitle: null, generatedTitle: null, sdkTitle: null };
    // A chat Threadgarden named ignores the SDK summary (fix round 1, M1); others keep it.
    expect(titleFor(noTitles)).toBe('Provisional');
    expect(titleFor({ ...noTitles, autoTitle: null })).toBe('Summary');
    expect(titleFor({ autoTitle: 'Provisional', firstPrompt: 'First prompt' })).toBe('Provisional');
    expect(titleFor({ firstPrompt: 'First prompt' })).toBe('First prompt');
  });

  it('v1.2: an SDK summary that is only the first prompt does not hide the provisional title', () => {
    // The SDK's summary falls back to the first prompt for a chat without a title.
    const prompt = 'Fix the login bug. It fails on Safari after the redirect.';
    expect(
      titleFor({ summary: prompt, firstPrompt: prompt, autoTitle: 'Fix the login bug.' }),
    ).toBe('Fix the login bug.');
    expect(
      titleFor({
        summary: ` ${prompt}
`,
        firstPrompt: prompt,
      }),
    ).toBe(titleFor({ firstPrompt: prompt }));
  });

  it('v1.2: a chat Threadgarden named ignores the SDK summary (only its last prompt for SDK chats)', () => {
    // Claude Code's own titles arrive as sdkTitle; the summary of an untitled
    // SDK chat is its last prompt, which must not replace Threadgarden's name.
    expect(
      titleFor({ summary: 'Third message', firstPrompt: 'First', autoTitle: 'Provisional' }),
    ).toBe('Provisional');
    expect(
      titleFor({ summary: 'Third message', autoTitle: 'Provisional', sdkTitle: 'Renamed in CLI' }),
    ).toBe('Renamed in CLI');
    // Without a Threadgarden name the summary still ranks above the first prompt.
    expect(titleFor({ summary: 'Third message', firstPrompt: 'First' })).toBe('Third message');
  });

  it('v1.2: generated and provisional titles are truncated to 80 chars like other non-custom ones', () => {
    const long = 'w '.repeat(100);
    expect(titleFor({ generatedTitle: long }).length).toBeLessThanOrEqual(80);
    expect(titleFor({ autoTitle: long }).length).toBeLessThanOrEqual(80);
  });
});

it('preserves ordinary titles that begin with the team prefix', () => {
  const text = '[Threadgarden team meeting] Review login';
  expect(titleFor({ firstPrompt: text })).toBe(text);
  expect(titleFor({ summary: text })).toBe(text);
});

it('keeps team instructions out of titles even for truncated native prompts', () => {
  const prefix = '[Threadgarden team \u00B7 Codex \u00B7 round 1]\nRole: reviewer';
  expect(titleFor({ firstPrompt: prefix + '\n[/Threadgarden team]\nReview login' })).toBe(
    'Review login',
  );
  expect(
    titleFor({ firstPrompt: prefix, summary: prefix, sdkTitle: prefix, autoTitle: 'My project' }),
  ).toBe('My project');
});

it('reads team prompts in the flattened form the Claude SDK stores', () => {
  // The SDK turns every newline into a space and cuts the first prompt at 200 characters.
  const native = (raw: string) => {
    const flat = raw.replaceAll('\n', ' ').trim();
    return flat.length > 200 ? flat.slice(0, 200).trim() + '\u2026' : flat;
  };
  const header = '[Threadgarden team \u00B7 Claude \u00B7 round 1]\nRole: reviewer';
  expect(titleFor({ firstPrompt: native(header + '\n[/Threadgarden team]\nReview login') })).toBe(
    'Review login',
  );
  const long = header + '\n' + 'Work with Codex. '.repeat(20) + '\n[/Threadgarden team]\nReview';
  expect(titleFor({ firstPrompt: native(long), autoTitle: 'My project' })).toBe('My project');
  const handoff = header + '\nThreadgarden handoff\n[/Threadgarden team]\nCheck the tests';
  expect(titleFor({ firstPrompt: native(handoff), autoTitle: 'My project' })).toBe('My project');
  expect(titleFor({ firstPrompt: '[Threadgarden team meeting] Review login' })).toBe(
    '[Threadgarden team meeting] Review login',
  );
});

const ACTIVE: Place = { kind: 'active' };
const ARCHIVED: Place = { kind: 'archived' };
const APP: Place = { kind: 'project', projectId: '/app' };

/** Chats of the project `/app`, some of them threads, in a real database. */
const nestable = () => {
  const db = openDb(':memory:');
  db.upsertProject({ projectId: '/app', path: '/app', displayName: 'app' });
  const store = new ThreadStore(db.raw);
  const trees = new FakeTrees();
  const chats = new FakeChats();
  const coordinator = new Coordinator({
    store,
    trees: trees as unknown as Worktrees,
    chats,
    isArchived: () => false,
    atOnce: () => 3,
    projectOf: () => '/app',
    changed: () => {},
    onError: (e) => {
      throw e;
    },
  });
  let live: LiveChat[] = [];
  const source = { list: () => live };
  const catalog = new Catalog({
    db,
    live: source,
    platform: 'linux',
    gitCommonDir: () => null,
    threadProject: (id) => (id === undefined ? undefined : store.get(id)?.projectId),
    isAway: (id) => db.getMovedChat(id)?.state === 'away',
    threads: { any: () => store.any(), known: (ids) => coordinator.known(ids) },
  });
  /** An indexed chat; the higher `at`, the further up it is listed. */
  const chat = (sessionId: string, at: number, title = `Chat ${sessionId}`) => {
    db.upsertSession({ sessionId, cwd: '/app', summary: title, lastModified: at }, '/app');
    catalog.invalidate();
  };
  /** Threads of `coordinatorId`, in plan order; their chats are made by `chat`. */
  const threads = (coordinatorId: string, ids: string[], over: Partial<ThreadRow> = {}) =>
    store.add(
      ids.map((sessionId, position) => ({
        sessionId,
        coordinatorId,
        position,
        title: `Plan ${sessionId}`,
        task: 'Do it.',
        agent: 'claude',
        effort: null,
        permissionMode: 'auto',
        state: 'working',
        branch: `threads/${sessionId}`,
        base: 'abc',
        repo: '/app',
        dir: `/trees/${sessionId}`,
        cwd: `/trees/${sessionId}`,
        projectId: '/app',
        worktree: 'present',
        archiveBranch: null,
        messagesLeft: 5,
        ownerStopped: false,
        error: null,
        nextMessage: null,
        turnBy: null,
        ...over,
      })),
    );
  const move = (id: string, bucket: 'active' | 'onHold' | 'archived') => {
    db.setBucket([id], bucket, {});
    catalog.bucketChanged([id], bucket);
  };
  const list = (place: Place, query?: string, order: ListOrder = 'stable') =>
    catalog.list(place, query, 50, undefined, order, true).items;
  /** Every page of a nested list. */
  const pages = (place: Place, limit: number, query?: string, order: ListOrder = 'stable') => {
    const out: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = catalog.list(place, query, limit, cursor, order, true);
      out.push(idsOf(page.items));
      cursor = page.nextCursor;
    } while (cursor && out.length < 20);
    return out;
  };
  return {
    db,
    store,
    trees,
    chats,
    source,
    coordinator,
    catalog,
    chat,
    threads,
    move,
    list,
    pages,
    setLive: (next: LiveChat[]) => (live = next),
  };
};
/** Coordinators c1, c2 and c3 (top to bottom), each with two threads above all of them. */
const three = () => {
  const t = nestable();
  for (const [i, c] of ['c1', 'c2', 'c3'].entries()) {
    t.chat(c, 300 - i);
    t.threads(c, [`${c}-a`, `${c}-b`]);
    t.chat(`${c}-a`, 500 + i);
    t.chat(`${c}-b`, 600 + i);
  }
  return t;
};
const idsOf = (items: ChatSummary[]) => items.map((s) => s.sessionId);
/** Each row with its threads. */
const treeOf = (items: ChatSummary[]) =>
  items.map((s) => [s.sessionId, s.threads?.map((t) => t.sessionId)]);
const liveChat = (sessionId: string, over: Partial<LiveChat> = {}): LiveChat => ({
  sessionId,
  cwd: '/app',
  status: 'working',
  live: true,
  ...over,
});

describe('nested lists', () => {
  const buckets = ['active', 'onHold', 'archived'] as const;
  it('reads live chats once for stopped queue entries, even in search and after archiving', () => {
    const t = nestable();
    t.chat('c', 1);
    t.setLive([liveChat('c')]);
    t.threads('c', ['one', 'two', 'old'], { state: 'stopped', worktree: 'removed' });
    t.move('old', 'archived');
    // As in the service, looking up a missing chat's status or folder can
    // rebuild the entire live overlay. A page must never do that per child.
    t.chats.status = (id) => t.catalog.summary(id)?.status;
    t.chats.cwd = (id) => t.catalog.summary(id)?.cwd;
    t.chats.existing = (ids) => t.catalog.summaries(ids).map((s) => s.sessionId);
    const reads = vi.spyOn(t.source, 'list');
    for (const query of [undefined, 'Plan one']) {
      expect(treeOf(t.list(ACTIVE, query))).toEqual([['c', ['one', 'two']]]);
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockClear();
    }
    expect(t.coordinator.list('c').filter((t) => t.canArchive)).toHaveLength(3);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('reports background work per nested chat, including idle chats, until the tasks end', () => {
    const t = three();
    t.setLive([
      liveChat('c1', { runningTasks: 3 }),
      liveChat('c1-a', { status: 'idle', runningTasks: 2 }),
    ]);
    const parent = () => t.list(ACTIVE).find((s) => s.sessionId === 'c1')!;
    const listed = parent();
    expect(listed.runningTasks).toBe(3);
    expect(listed.threads!.map((thread) => thread.runningTasks)).toEqual([2, undefined]);
    t.setLive([liveChat('c1-a')]);
    expect(parent().threads![0]).not.toHaveProperty('runningTasks');
  });

  it.each(['stable', 'status'] as const)('counts nested roots across all %s pages', (order) => {
    const t = three();
    t.move('c1-a', 'archived');
    t.move('c2', 'onHold');
    t.move('c3-a', 'onHold');
    t.threads('fresh', ['fresh-a', 'indexed', 'queued']);
    t.chat('indexed', 900);
    t.setLive([liveChat('fresh'), liveChat('fresh-a', { status: 'needsYou' })]);
    const counts = t.catalog.counts(true);
    for (const kind of [...buckets, 'needsYou', 'running'] as const) {
      expect(counts[kind]).toBe(t.pages({ kind }, 1, undefined, order).flat().length);
    }
    expect(counts).toMatchObject({ active: 3, all: 3, archived: 1, onHold: 1 });
    expect(t.catalog.counts()).toMatchObject({ active: 9, all: 9, archived: 1, onHold: 2 });
    const nested = t.list(ACTIVE).find((s) => s.sessionId === 'fresh')!.threads!;
    expect(nested.map((item) => item.hasChat)).toEqual([true, true, false]);
    t.db.setProjectHidden('/app', true);
    t.catalog.invalidate();
    const hidden = t.catalog.counts(true);
    expect(hidden).toMatchObject({ active: 0, all: 0, archived: 0, onHold: 0 });
    for (const kind of buckets)
      expect(t.pages({ kind }, 1, undefined, order).flat()).toHaveLength(0);
  });

  it.each(buckets)('puts threads under their coordinator in %s', (bucket) => {
    const t = three();
    for (const c of ['c1', 'c2', 'c3'])
      for (const id of [c, `${c}-a`, `${c}-b`]) t.move(id, bucket);
    const tree = [
      ['c1', ['c1-a', 'c1-b']],
      ['c2', ['c2-a', 'c2-b']],
      ['c3', ['c3-a', 'c3-b']],
    ];
    expect(treeOf(t.list({ kind: bucket }))).toEqual(tree);
    const include = bucket === 'active' ? [] : [bucket];
    expect(treeOf(t.list({ ...APP, include } as Place))).toEqual(tree);
  });

  it.each(['stable', 'status'] as const)('fills every page, in the %s order', (order) => {
    const t = three();
    t.chat('x', 100);
    t.chat('y', 700);
    expect(t.pages(ACTIVE, 2, undefined, order)).toEqual([['y', 'c1'], ['c2', 'c3'], ['x']]);
    expect(t.pages(APP, 2, 'app', order)).toEqual([['y', 'c1'], ['c2', 'c3'], ['x']]);
  });

  it('counts a thread on hold as not archived', () => {
    const t = three();
    t.move('c1-a', 'onHold');
    t.move('c2', 'onHold');
    expect(treeOf(t.list(ACTIVE))).toEqual([
      ['c1', ['c1-a', 'c1-b']],
      ['c3', ['c3-a', 'c3-b']],
    ]);
    expect(treeOf(t.list({ kind: 'onHold' }))).toEqual([['c2', ['c2-a', 'c2-b']]]);
  });

  it('lists a thread archived or brought back alone by itself', () => {
    const t = three();
    t.move('c1-a', 'archived');
    for (const id of ['c2', 'c2-a']) t.move(id, 'archived');
    const archived = t.list(ARCHIVED);
    expect(treeOf(archived)).toEqual([
      ['c1-a', undefined],
      ['c2', ['c2-a']],
    ]);
    expect(archived[0]!.threadOf).toEqual({ coordinatorId: 'c1', title: 'Chat c1' });
    expect(archived[0]!.chatThread).toMatchObject({
      sessionId: 'c1-a',
      branch: 'threads/c1-a',
      worktree: 'present',
      hasChat: true,
    });
    const active = t.list(ACTIVE);
    expect(treeOf(active)).toEqual([
      ['c2-b', undefined],
      ['c1', ['c1-b']],
      ['c3', ['c3-a', 'c3-b']],
    ]);
    expect(active[0]!.threadOf).toEqual({ coordinatorId: 'c2', title: 'Chat c2' });
  });

  it('lists the threads of a coordinator that was deleted or moved away as ordinary chats', () => {
    const t = three();
    t.db.deleteSession('c1');
    t.db.setMovedChat({ sessionId: 'c2', state: 'away', peerMachineId: 'm', peerName: 'm', at: 1 });
    t.catalog.invalidate();
    const items = t.list(ACTIVE);
    expect(idsOf(items)).toEqual(['c2-b', 'c1-b', 'c2-a', 'c1-a', 'c3']);
    expect(t.catalog.counts(true).active).toBe(items.length);
    expect(items.some((s) => s.threadOf || s.chatThread)).toBe(false);
    expect(idsOf(t.list(ACTIVE, 'chat c1'))).toEqual(['c1-b', 'c1-a']);
  });

  it('shows threads that never got a chat, wherever the coordinator is', () => {
    const t = nestable();
    t.chat('c', 100);
    t.threads('c', ['failed'], { state: 'failed', error: 'No room.', worktree: 'removed' });
    t.store.add([{ ...t.store.get('failed')!, sessionId: 'queued', position: 1, state: 'queued' }]);
    for (const place of [ACTIVE, ARCHIVED]) {
      t.move('c', place.kind as 'active');
      expect(t.list(place)[0]!.threads).toMatchObject([
        { sessionId: 'failed', title: 'Plan failed', state: 'failed', error: 'No room.' },
        { sessionId: 'queued', state: 'queued' },
      ]);
    }
  });

  it('gives what is known of the changes, and starts no check', async () => {
    const t = nestable();
    t.chat('c', 100);
    t.threads('c', ['a'], { state: 'ready' });
    expect(t.list(ACTIVE)[0]!.threads![0]).not.toHaveProperty('changes');
    await settle();
    expect(t.trees.measured).toBe(0);
    t.coordinator.list('c');
    await settle();
    expect(t.list(ACTIVE)[0]!.threads![0]!.changes).toEqual(SOME);
  });

  it('shows the title the owner gave a thread', () => {
    const t = three();
    t.db.setCustomTitle('c1-a', 'Renamed');
    t.catalog.invalidate();
    expect(t.list(ACTIVE)[0]!.threads!.map((x) => x.title)).toEqual(['Renamed', 'Chat c1-b']);
  });

  it("leaves the coordinator's row as it is", () => {
    const t = three();
    t.setLive([liveChat('c2-a', { status: 'needsYou' })]);
    const own = t.catalog.list(ACTIVE, undefined, 50).items.find((s) => s.sessionId === 'c2')!;
    const { threads, ...row } = t.list(ACTIVE)[1]!;
    expect(threads).toHaveLength(2);
    expect(row).toEqual(own);
  });

  it('lists threads by themselves in Needs you and Running', () => {
    const t = three();
    t.setLive([
      liveChat('c1-a', { status: 'needsYou' }),
      liveChat('c1', { status: 'needsYou' }),
      liveChat('c2-a'),
      liveChat('c2'),
    ]);
    for (const [kind, c] of [
      ['needsYou', 'c1'],
      ['running', 'c2'],
    ] as const) {
      const items = t.list({ kind });
      expect(treeOf(items)).toEqual([
        [`${c}-a`, undefined],
        [c, [`${c}-a`, `${c}-b`]],
      ]);
      expect(items[0]!.threadOf).toEqual({ coordinatorId: c, title: `Chat ${c}` });
      expect(items[1]).not.toHaveProperty('threadOf');
      expect(idsOf(t.list({ kind }, `chat ${c}-a`))).toEqual([`${c}-a`]);
    }
  });

  it.each(['stable', 'status'] as const)(
    'finds a coordinator by its threads, once and in its place, in the %s order',
    (order) => {
      const t = three();
      t.chat('x', 299.5, 'Parser too');
      for (const id of ['c3', 'c3-a', 'c3-b', 'c1-b']) t.db.setCustomTitle(id, `Parser ${id}`);
      // Its own bucket doesn't matter: it is listed where its coordinator is.
      t.move('c1-b', 'onHold');
      t.catalog.invalidate();
      expect(idsOf(t.list(ACTIVE, 'parser', order))).toEqual(['c1', 'x', 'c3']);
      expect(t.pages(ACTIVE, 2, 'parser', order)).toEqual([['c1', 'x'], ['c3']]);
      expect(t.list({ kind: 'onHold' }, 'parser', order)).toEqual([]);
      t.db.setFts('c2-a', 'a word only in the transcript: zebra');
      expect(idsOf(t.list(APP, 'zebra', order))).toEqual(['c2']);
    },
  );

  it('finds a coordinator by a thread without a chat, or one not indexed yet', () => {
    const t = nestable();
    t.chat('c', 100);
    t.threads('c', ['queued', 'fresh']);
    t.db.setAutoTitle('fresh', 'Brand new');
    t.setLive([liveChat('fresh'), liveChat('lead')]);
    t.threads('lead', ['other']);
    expect(idsOf(t.list(ACTIVE, 'plan queued'))).toEqual(['c']);
    expect(idsOf(t.list(ACTIVE, 'brand new'))).toEqual(['c']);
    expect(idsOf(t.list(ACTIVE, 'plan other'))).toEqual(['lead']);
  });

  it.each(['stable', 'status'] as const)(
    'never lists a thread that just started by itself, in the %s order',
    (order) => {
      const t = three();
      t.threads('fresh', ['new-a', 'new-b', 'c-old']);
      t.chat('c-old', 900);
      // None of these is indexed yet, the coordinator neither.
      t.setLive([
        liveChat('new-a', { lastActivity: 1000 }),
        liveChat('new-b', { lastActivity: 1001 }),
        liveChat('fresh', { lastActivity: 999 }),
      ]);
      expect(treeOf(t.list(ACTIVE, undefined, order))[0]).toEqual([
        'fresh',
        ['new-a', 'new-b', 'c-old'],
      ]);
      expect(t.pages(ACTIVE, 2, undefined, order).flat()).toEqual(['fresh', 'c1', 'c2', 'c3']);
    },
  );

  it('neither skips nor repeats a row while threads start and end between pages', () => {
    const t = three();
    t.threads('c2', ['late'], { position: 2 });
    const first = t.catalog.list(ACTIVE, undefined, 2, undefined, 'stable', true);
    expect(idsOf(first.items)).toEqual(['c1', 'c2']);
    t.setLive([liveChat('late', { lastActivity: 299 }), liveChat('c3-a')]);
    const next = t.catalog.list(ACTIVE, undefined, 2, first.nextCursor, 'stable', true);
    expect(idsOf(next.items)).toEqual(['c3']);
    expect(next.nextCursor).toBeUndefined();
  });

  it('changes nothing for a caller that does not ask', () => {
    const t = three();
    const rows = ['c3-b', 'c2-b', 'c1-b', 'c3-a', 'c2-a', 'c1-a', 'c1', 'c2', 'c3'];
    for (const query of [undefined, 'chat c']) {
      const { items } = t.catalog.list(ACTIVE, query, 50);
      expect(idsOf(items)).toEqual(rows);
      expect(items.some((s) => 'threads' in s || 'threadOf' in s)).toBe(false);
    }
  });

  it('reads the threads of a page in one go, and nothing when there are none', () => {
    const count = (t: ReturnType<typeof nestable>) => {
      const seen: string[] = [];
      const prepare = t.db.raw.prepare.bind(t.db.raw);
      t.db.raw.prepare = (sql) => {
        if (/FROM chat_threads/.test(sql)) seen.push(sql);
        return prepare(sql);
      };
      t.list(ACTIVE);
      return seen.length;
    };
    const one = nestable();
    one.chat('c1', 1);
    one.threads('c1', ['a']);
    expect(count(three())).toBe(count(one));
    const none = nestable();
    none.chat('x', 1);
    // Only whether there is any.
    expect(count(none)).toBe(1);
  });

  it('looks threads up by index, and still walks the order index for a page', () => {
    const t = three();
    const plans: string[] = [];
    const prepare = t.db.raw.prepare.bind(t.db.raw);
    const explain = (sql: string, params: number) =>
      prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array<string>(params).fill('[]'))
        .map((r) => String(r.detail))
        .join('\n');
    t.db.raw.prepare = (sql) => {
      if (/chat_threads t|FROM chat_threads WHERE session_id IN/.test(sql))
        plans.push(explain(sql, sql.split('?').length - 1));
      return prepare(sql);
    };
    t.list(ACTIVE);
    expect(plans.length).toBeGreaterThanOrEqual(3);
    for (const plan of plans) expect(plan).not.toMatch(/SCAN (t|chat_threads)\b/);
    const page = plans.find((p) => /sidebar_order_at/.test(p));
    expect(page).toMatch(/SEARCH t USING INDEX sqlite_autoindex_chat_threads_1 \(session_id=\?\)/);
    expect(page).not.toMatch(/TEMP B-TREE/);
  });
});
