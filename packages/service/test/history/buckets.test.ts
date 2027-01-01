/**
 * v1.2 buckets (design §3): Active / On hold / Archived in the db, the
 * catalog, quick search and the history handlers.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { ChatStatus, EventMsg } from '@threadgarden/protocol';
import { checkResume } from '../../src/external/resume-safety.js';
import type { ExternalSession } from '../../src/external/poller.js';
import { Buckets, type BucketThreads } from '../../src/history/buckets.js';
import { Catalog, type LiveChat } from '../../src/history/catalog.js';
import { openDb, type Db } from '../../src/history/db.js';
import { Indexer } from '../../src/history/indexer.js';
import { migrate } from '../../src/history/migrations.js';
import { createQuickSearch } from '../../src/history/search.js';
import { registerHistoryHandlers } from '../../src/server/handlers/history.js';
import { Router } from '../../src/server/router.js';
import { generateCorpus } from '../../src/testing/corpus.js';

const opts = { platform: 'linux' as const, gitCommonDir: () => null };
const BASE = 1_700_000_000_000;
const DAY = 86_400_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON results in tests
type Any = Record<string, any>;

/**
 * 12 sessions over 3 projects: `session-i` is in `/work/proj-(i % 3)` and was
 * last modified at `BASE + i minutes`.
 */
const setup = async (
  sessions = 12,
  projects = 3,
  db: Db = openDb(':memory:'),
  threads?: BucketThreads,
) => {
  const adapter = generateCorpus({ sessions, projects, bigSessionMessages: 0 });
  await new Indexer(adapter, db, () => {}, opts).fullSync();
  let live: LiveChat[] = [];
  let externals: ExternalSession[] = [];
  let now = BASE + 100 * DAY;
  const events: EventMsg[] = [];
  const catalog = new Catalog({
    db,
    live: { list: () => live },
    externals: () => externals,
    now: () => now,
    ...opts,
  });
  const bucketMoves: [string[], string][] = [];
  const buckets = new Buckets({
    db,
    catalog,
    emit: (e) => events.push(e),
    now: () => now,
    onChanged: (ids, bucket) => bucketMoves.push([[...ids], bucket]),
    ...(threads ? { threads } : {}),
  });
  const router = new Router();
  registerHistoryHandlers(router, {
    db,
    catalog,
    quickSearch: createQuickSearch(db, catalog),
    buckets,
  });
  const call = async (method: string, params: unknown = {}): Promise<Any> => {
    const r = await router.dispatch({ id: 1, method, params } as never, {
      clientId: 'c',
      origin: 'local',
    });
    if ('error' in r) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.result as Any;
  };
  const list = async (place: Any, limit = 50, query?: string): Promise<Any[]> => {
    const out: Any[] = [];
    let cursor: string | undefined;
    do {
      const r = await call('sessions.list', {
        place,
        limit,
        ...(cursor ? { cursor } : {}),
        ...(query ? { query } : {}),
      });
      out.push(...r.items);
      cursor = r.nextCursor;
    } while (cursor);
    return out;
  };
  const ids = async (place: Any, limit = 50, query?: string) =>
    (await list(place, limit, query)).map((i) => i.sessionId as string);
  const setBucket = (sessionIds: string[], bucket: string, extra: Any = {}) =>
    call('chat.setBucket', { sessionIds, bucket, ...extra });
  return {
    db,
    catalog,
    buckets,
    events,
    bucketMoves,
    call,
    list,
    ids,
    setBucket,
    setLive: (l: LiveChat[]) => (live = l),
    setExternals: (e: ExternalSession[]) => (externals = e),
    setNow: (t: number) => (now = t),
  };
};

const lc = (
  sessionId: string,
  cwd: string,
  status: ChatStatus,
  extra: Partial<LiveChat> = {},
): LiveChat => ({ sessionId, cwd, status, live: status !== 'paused', ...extra });

const ext = (
  sessionId: string,
  cwd: string,
  extra: Partial<ExternalSession> = {},
): ExternalSession => ({
  sessionId,
  cwd,
  kind: 'interactive',
  startedAt: BASE,
  pid: 42,
  raw: {},
  ...extra,
});

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `session-${to - i}`);

describe('buckets: migration', () => {
  it('upgrades an existing v1.1 database; existing chats are active, titles and pins kept', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-buckets-'));
    try {
      const file = join(dir, 'threadgarden.db');
      const raw = new DatabaseSync(file);
      migrate(raw, 4); // the v1.1 schema
      raw
        .prepare(
          `INSERT INTO sessions (session_id, project_id, cwd, last_modified) VALUES (?, ?, ?, ?)`,
        )
        .run('old', '/work/a', '/work/a', BASE);
      raw
        .prepare('INSERT INTO meta (session_id, custom_title, pinned) VALUES (?, ?, ?)')
        .run('old', 'My title', 1);
      raw.close();

      const db = openDb(file);
      const version = db.raw.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(version.user_version).toBeGreaterThan(4);
      expect(db.getSession('old')).toMatchObject({
        customTitle: 'My title',
        pinned: true,
        bucket: 'active',
        holdUntil: null,
        holdNote: null,
        backAt: null,
      });
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('an unknown stored bucket (a newer Threadgarden) reads as active', async () => {
    const t = await setup();
    t.db.raw
      .prepare(`INSERT INTO chat_buckets (session_id, bucket) VALUES ('session-3', 'someday')`)
      .run();
    t.catalog.invalidate();
    expect(t.db.getSession('session-3')?.bucket).toBe('active');
    expect(await t.ids({ kind: 'active' })).toContain('session-3');
    expect((await t.call('places.counts')).active).toBe(12);
  });
});

describe('buckets: chat.setBucket', () => {
  it('moves one chat or many; summaries carry the bucket, until and note', async () => {
    const t = await setup();
    expect(t.catalog.summary('session-1')).toMatchObject({
      bucket: 'active',
      backFromHold: false,
    });
    expect(await t.setBucket(['session-1'], 'archived')).toEqual({ updated: 1, skipped: [] });
    expect(t.catalog.summary('session-1')?.bucket).toBe('archived');

    const until = BASE + 101 * DAY;
    expect(
      await t.setBucket(['session-2', 'session-3', 'session-2'], 'onHold', {
        holdUntil: until,
        holdNote: 'waiting for review from Petr',
      }),
    ).toEqual({ updated: 2, skipped: [] });
    expect(t.catalog.summary('session-2')).toMatchObject({
      bucket: 'onHold',
      holdUntil: until,
      holdNote: 'waiting for review from Petr',
    });
    // An indefinite hold has neither.
    await t.setBucket(['session-4'], 'onHold');
    expect(t.catalog.summary('session-4')).not.toHaveProperty('holdUntil');
    expect(t.catalog.summary('session-4')).not.toHaveProperty('holdNote');

    // Moving on clears the hold details.
    await t.setBucket(['session-2'], 'active');
    const s2 = t.catalog.summary('session-2');
    expect(s2?.bucket).toBe('active');
    expect(s2).not.toHaveProperty('holdUntil');
    expect(s2).not.toHaveProperty('holdNote');
    await t.setBucket(['session-3'], 'archived');
    expect(t.catalog.summary('session-3')).not.toHaveProperty('holdUntil');

    // Lists change: one sessions.changed per call, with the moved ids.
    const changed = t.events.filter((e) => e.event === 'sessions.changed');
    expect(changed.map((e) => (e.data as { sessionIds: string[] }).sessionIds)).toEqual([
      ['session-1'],
      ['session-2', 'session-3'],
      ['session-4'],
      ['session-2'],
      ['session-3'],
    ]);
  });

  it('refuses to archive a chat Threadgarden runs (LIVE) or one running elsewhere (RUNNING); unknown ids are skipped', async () => {
    const t = await setup();
    t.setLive([
      lc('session-0', '/work/proj-0', 'idle'),
      lc('session-1', '/work/proj-1', 'paused'),
      lc('session-2', '/work/proj-2', 'working'),
    ]);
    t.setExternals([
      ext('session-5', '/work/proj-2', { status: 'busy' }),
      ext('session-6', '/work/proj-0', { status: 'idle' }),
    ]);
    const r = await t.setBucket(
      ['session-0', 'session-1', 'session-2', 'session-5', 'session-6', 'nope'],
      'archived',
    );
    expect(r).toEqual({
      updated: 2,
      skipped: [
        { sessionId: 'session-0', reason: 'LIVE' },
        { sessionId: 'session-2', reason: 'LIVE' },
        { sessionId: 'session-5', reason: 'RUNNING' },
        { sessionId: 'nope', reason: 'NOT_FOUND' },
      ],
    });
    expect(t.catalog.summary('session-1')?.bucket).toBe('archived'); // paused: no process
    expect(t.catalog.summary('session-6')?.bucket).toBe('archived'); // idle external
    expect(t.catalog.summary('session-0')?.bucket).toBe('active');
    // A live chat may be put on hold.
    expect(await t.setBucket(['session-0'], 'onHold')).toEqual({ updated: 1, skipped: [] });
    // After it ends, archiving it works.
    t.setLive([]);
    expect(await t.setBucket(['session-0', 'session-2'], 'archived')).toEqual({
      updated: 2,
      skipped: [],
    });
  });

  it('a chat Threadgarden runs that was never indexed can be put in a bucket', async () => {
    const t = await setup();
    t.setLive([lc('fresh', '/work/proj-0', 'idle', { live: false })]);
    await t.setBucket(['fresh'], 'onHold', { holdNote: 'later' });
    expect(t.catalog.summary('fresh')).toMatchObject({ bucket: 'onHold', holdNote: 'later' });
    expect(await t.ids({ kind: 'onHold' })).toEqual(['fresh']);
    expect((await t.call('places.counts')).onHold).toBe(1);
  });

  // Files in a chat: an archived chat's watched files are let go of.
  it('tells its owner which chats moved to which bucket', async () => {
    const t = await setup();
    await t.setBucket(['session-1', 'session-2'], 'archived');
    await t.setBucket(['session-3'], 'onHold');
    expect(t.bucketMoves).toEqual([
      [['session-1', 'session-2'], 'archived'],
      [['session-3'], 'onHold'],
    ]);
  });

  it('rejects a note over 200 characters', async () => {
    const t = await setup();
    await expect(
      t.setBucket(['session-1'], 'onHold', { holdNote: 'x'.repeat(201) }),
    ).rejects.toThrow('INVALID_PARAMS');
  });
});

describe('buckets: places and counts', () => {
  it('Active, On hold and Archived list their chats; all is an alias of active', async () => {
    const t = await setup();
    await t.setBucket(['session-1', 'session-4'], 'onHold');
    await t.setBucket(['session-2', 'session-7', 'session-11'], 'archived');
    const active = range(0, 11).filter(
      (id) => !['session-1', 'session-4', 'session-2', 'session-7', 'session-11'].includes(id),
    );
    expect(await t.ids({ kind: 'active' })).toEqual(active);
    expect(await t.ids({ kind: 'all' })).toEqual(active);
    // Paged lists (keyset) give the same rows.
    expect(await t.ids({ kind: 'active' }, 2)).toEqual(active);
    expect(await t.ids({ kind: 'onHold' })).toEqual(['session-4', 'session-1']);
    expect(await t.ids({ kind: 'archived' }, 1)).toEqual(['session-11', 'session-7', 'session-2']);
    expect(await t.call('places.counts')).toEqual({
      needsYou: 0,
      running: 0,
      all: 7,
      active: 7,
      onHold: 2,
      archived: 3,
    });
  });

  it('live and external chats sort into their bucket; counts match the lists', async () => {
    const t = await setup();
    await t.setBucket(['session-3'], 'onHold');
    await t.setBucket(['session-6'], 'archived');
    t.setLive([
      lc('session-3', '/work/proj-0', 'idle'),
      lc('session-6', '/work/proj-0', 'paused'),
      lc('unindexed', '/work/proj-1', 'idle'),
    ]);
    t.setExternals([ext('session-9', '/work/proj-0', { status: 'idle' })]);
    const counts = await t.call('places.counts');
    for (const kind of ['active', 'onHold', 'archived'] as const) {
      const listed = await t.list({ kind });
      expect(listed.length, kind).toBe(counts[kind]);
      expect(new Set(listed.map((i) => i.bucket)), kind).toEqual(new Set([kind]));
    }
    expect(await t.ids({ kind: 'onHold' })).toEqual(['session-3']);
    expect(await t.ids({ kind: 'archived' })).toEqual(['session-6']);
    expect(await t.ids({ kind: 'active' })).toContain('unindexed');
    expect(counts.active).toBe(11);
    expect(counts.all).toBe(11);
  });

  it('hidden projects are left out of the bucket places, like All chats', async () => {
    const t = await setup();
    await t.setBucket(['session-0', 'session-1'], 'archived');
    t.db.setProjectHidden('/work/proj-0', true);
    t.catalog.invalidate();
    expect(await t.ids({ kind: 'archived' })).toEqual(['session-1']);
    const counts = await t.call('places.counts');
    expect(counts).toMatchObject({ active: 7, archived: 1, onHold: 0 });
    // The project itself still lists its chats.
    expect(
      await t.ids({ kind: 'project', projectId: '/work/proj-0', include: ['archived'] }),
    ).toContain('session-0');
  });

  it('a project lists its active chats; include adds on-hold and archived ones', async () => {
    const t = await setup();
    // proj-0: sessions 0, 3, 6, 9
    await t.setBucket(['session-3'], 'onHold');
    await t.setBucket(['session-6'], 'archived');
    t.setLive([lc('session-9', '/work/proj-0', 'idle')]);
    await t.setBucket(['session-9'], 'onHold');
    const proj = (include?: string[]) =>
      t.ids({ kind: 'project', projectId: '/work/proj-0', ...(include ? { include } : {}) });
    expect(await proj()).toEqual(['session-0']);
    expect(await proj(['onHold'])).toEqual(['session-9', 'session-3', 'session-0']);
    expect(await proj(['archived'])).toEqual(['session-6', 'session-0']);
    expect(await proj(['onHold', 'archived'])).toEqual([
      'session-9',
      'session-6',
      'session-3',
      'session-0',
    ]);
    // A query searches the same rows.
    expect(await t.ids({ kind: 'project', projectId: '/work/proj-0' }, 50, 'proj-0')).toEqual([
      'session-0',
    ]);
    expect(
      await t.ids(
        { kind: 'project', projectId: '/work/proj-0', include: ['archived'] },
        50,
        'proj-0',
      ),
    ).toEqual(['session-6', 'session-0']);
  });

  it('a query in a bucket place searches only that bucket', async () => {
    const t = await setup();
    await t.setBucket(['session-2'], 'archived');
    await t.call('meta.update', { sessionId: 'session-2', customTitle: 'zebra crossing' });
    await t.call('meta.update', { sessionId: 'session-5', customTitle: 'zebra stripes' });
    expect(await t.ids({ kind: 'archived' }, 50, 'zebra')).toEqual(['session-2']);
    expect(await t.ids({ kind: 'active' }, 50, 'zebra')).toEqual(['session-5']);
    expect(await t.ids({ kind: 'all' }, 50, 'zebra')).toEqual(['session-5']);
    expect(await t.ids({ kind: 'onHold' }, 50, 'zebra')).toEqual([]);
  });

  it('Needs you and Running span every bucket (Needs you precedence unchanged)', async () => {
    const t = await setup();
    await t.setBucket(['session-0', 'session-1'], 'onHold');
    await t.setBucket(['session-2', 'session-5'], 'archived');
    t.setLive([
      lc('session-0', '/work/proj-0', 'needsYou'),
      lc('session-1', '/work/proj-1', 'working'),
    ]);
    t.setExternals([ext('session-2', '/work/proj-2', { status: 'waiting' })]);
    t.db.setTurnEnded('session-5', 10);
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-2', 'session-0', 'session-5']);
    expect(await t.ids({ kind: 'running' })).toEqual(['session-1']);
    expect(await t.call('places.counts')).toMatchObject({ needsYou: 3, running: 1 });
    // ...while their bucket place still holds them.
    expect(await t.ids({ kind: 'onHold' })).toEqual(['session-0', 'session-1']);
  });
});

describe('buckets: quick search', () => {
  it('archived matches are flagged and come after all other matches', async () => {
    const t = await setup();
    await t.call('meta.update', { sessionId: 'session-1', customTitle: 'flux capacitor' });
    await t.call('meta.update', { sessionId: 'session-2', customTitle: 'flux capacitor repair' });
    await t.call('meta.update', { sessionId: 'session-3', customTitle: 'flux capacitor notes' });
    await t.setBucket(['session-1'], 'archived');
    await t.setBucket(['session-3'], 'onHold');
    const r = await t.call('search.quick', { query: 'flux capacitor', limit: 10 });
    const hits = r.items as Any[];
    expect(hits.map((h) => h.sessionId).sort()).toEqual(['session-1', 'session-2', 'session-3']);
    expect(hits.at(-1)).toMatchObject({ sessionId: 'session-1', archived: true });
    for (const h of hits.slice(0, -1)) expect(h).not.toHaveProperty('archived');
  });

  it('up to 3 slots are kept for archived matches, however many others match', async () => {
    const t = await setup(30, 3);
    for (let i = 0; i < 30; i++) {
      await t.call('meta.update', {
        sessionId: `session-${i}`,
        customTitle: `flux capacitor ${i}`,
      });
    }
    const archivedIds = (hits: Any[]) =>
      hits.filter((h) => h.archived === true).map((h) => h.sessionId as string);

    await t.setBucket(['session-3'], 'archived');
    let hits = (await t.call('search.quick', { query: 'flux capacitor', limit: 20 }))
      .items as Any[];
    expect(hits).toHaveLength(20);
    expect(archivedIds(hits)).toEqual(['session-3']);
    expect(hits.at(-1)).toMatchObject({ sessionId: 'session-3', archived: true });

    await t.setBucket(['session-4', 'session-5', 'session-6', 'session-7'], 'archived');
    hits = (await t.call('search.quick', { query: 'flux capacitor', limit: 20 })).items as Any[];
    expect(hits).toHaveLength(20);
    expect(archivedIds(hits)).toHaveLength(3);
    for (const h of hits.slice(0, 17)) expect(h).not.toHaveProperty('archived');
  });
});

describe('buckets: back from hold', () => {
  it('a hold that ran out returns the chat to Active, under Needs you, once; markSeen clears it', async () => {
    const t = await setup();
    const now = BASE + 100 * DAY;
    await t.setBucket(['session-4'], 'onHold', { holdUntil: now + 60_000, holdNote: 'Petr' });
    await t.setBucket(['session-5'], 'onHold', { holdUntil: now + 120_000 });
    await t.setBucket(['session-6'], 'onHold'); // indefinitely
    t.db.setTurnEnded('session-7', now + 90_000); // unread, between the two holds
    t.events.length = 0;

    t.buckets.sweepHolds(); // nothing is due yet
    expect(t.events).toEqual([]);

    t.setNow(now + 200_000);
    t.buckets.sweepHolds();
    expect(t.events).toEqual([
      // In the order they came due.
      { event: 'sessions.changed', data: { sessionIds: ['session-4', 'session-5'] } },
      {
        event: 'chatBackFromHold',
        data: { sessionId: 'session-4', title: expect.any(String), projectName: 'proj-1' },
      },
      {
        event: 'chatBackFromHold',
        data: { sessionId: 'session-5', title: expect.any(String), projectName: 'proj-2' },
      },
    ]);
    expect(t.catalog.summary('session-4')).toMatchObject({ bucket: 'active', backFromHold: true });
    expect(t.catalog.summary('session-4')).not.toHaveProperty('holdUntil');
    expect(t.catalog.summary('session-4')).not.toHaveProperty('holdNote');
    // After the chats waiting on the user, alongside unread ones (most recent first).
    t.setLive([lc('session-0', '/work/proj-0', 'needsYou')]);
    expect(await t.ids({ kind: 'needsYou' })).toEqual([
      'session-0',
      'session-5',
      'session-7',
      'session-4',
    ]);
    expect((await t.call('places.counts')).needsYou).toBe(4);
    expect(await t.ids({ kind: 'onHold' })).toEqual(['session-6']);
    expect(await t.ids({ kind: 'active' })).toContain('session-4');

    // Once only.
    t.events.length = 0;
    t.buckets.sweepHolds();
    expect(t.events).toEqual([]);

    expect(t.db.clearBackFromHold('session-4')).toBe(true);
    expect(t.db.clearBackFromHold('session-4')).toBe(false);
    expect(t.catalog.summary('session-4')?.backFromHold).toBe(false);
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-0', 'session-5', 'session-7']);
  });

  it('a chat back from hold that works or waits on the user is not flagged', async () => {
    const t = await setup();
    const now = BASE + 100 * DAY;
    await t.setBucket(['session-1', 'session-2'], 'onHold', { holdUntil: now - 1 });
    t.setLive([lc('session-1', '/work/proj-1', 'working')]);
    t.setExternals([ext('session-2', '/work/proj-2', { status: 'waiting' })]);
    t.buckets.sweepHolds();
    expect(t.catalog.summary('session-1')?.backFromHold).toBe(false);
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-2']);
    t.setLive([lc('session-1', '/work/proj-1', 'idle')]);
    expect(t.catalog.summary('session-1')?.backFromHold).toBe(true);
  });

  it('putting a chat on hold until a past time brings it back at once; moving it clears the flag', async () => {
    const t = await setup();
    await t.setBucket(['session-1'], 'onHold', { holdUntil: BASE });
    expect(t.catalog.summary('session-1')).toMatchObject({ bucket: 'active', backFromHold: true });
    expect(t.events.some((e) => e.event === 'chatBackFromHold')).toBe(true);
    await t.setBucket(['session-1'], 'active');
    expect(t.catalog.summary('session-1')?.backFromHold).toBe(false);
  });
});

describe('buckets: auto-unarchive', () => {
  it('external sessions that work or wait on the user bring archived chats back', async () => {
    const t = await setup();
    await t.setBucket(['session-1', 'session-2', 'session-3', 'session-4'], 'archived');
    await t.setBucket(['session-5'], 'onHold');
    t.events.length = 0;
    t.buckets.unarchiveRunning([
      ext('session-1', '/work/proj-1', { status: 'busy' }),
      ext('session-2', '/work/proj-2', { state: 'blocked', kind: 'background' }),
      ext('session-3', '/work/proj-0', { status: 'idle' }),
      ext('session-5', '/work/proj-2', { status: 'busy' }),
    ]);
    expect(t.events).toEqual([
      { event: 'sessions.changed', data: { sessionIds: ['session-1', 'session-2'] } },
    ]);
    expect(await t.ids({ kind: 'archived' })).toEqual(['session-4', 'session-3']);
    expect(t.catalog.summary('session-5')?.bucket).toBe('onHold'); // only archived chats return
    t.events.length = 0;
    t.buckets.unarchiveRunning([ext('session-1', '/work/proj-1', { status: 'busy' })]);
    expect(t.events).toEqual([]); // nothing left to bring back
  });

  /** A background session listed without a process: stuck, or still running. */
  const stuck = (state: string, extra: Partial<ExternalSession> = {}): ExternalSession =>
    ext('session-5', '/work/proj-2', {
      kind: 'background',
      shortId: 'old123',
      pid: undefined,
      state,
      ...extra,
    });

  it('archives a working background session without a pid and keeps it out of Running across polls', async () => {
    const t = await setup();
    const stale = stuck('working');
    t.setExternals([stale]);
    expect(await t.ids({ kind: 'running' })).toContain('session-5');
    expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
    expect(
      checkResume({
        sessionId: 'session-5',
        external: [stale],
        lastModified: BASE,
        now: BASE + 100 * DAY,
      }).status,
    ).toBe('blocked');
    const restarted = new Buckets({ db: t.db, catalog: t.catalog, emit: () => {} });
    for (const buckets of [t.buckets, restarted]) buckets.unarchiveRunning([stale]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('archived');
    expect(await t.ids({ kind: 'active' })).not.toContain('session-5');
    expect(await t.ids({ kind: 'running' })).not.toContain('session-5');
    expect(t.catalog.counts().running).toBe(0);
  });

  it('archives a blocked background session without a pid but keeps it under Needs you', async () => {
    const t = await setup();
    const blocked = stuck('blocked', { waitingFor: 'Approve a command' });
    t.setExternals([blocked]);
    expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
    t.buckets.unarchiveRunning([blocked]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('archived');
    expect(await t.ids({ kind: 'active' })).not.toContain('session-5');
    // It may be waiting for real: archiving never hides a request from the user.
    expect(await t.ids({ kind: 'needsYou' })).toContain('session-5');
    expect(t.catalog.counts().needsYou).toBe(1);
  });

  it('refuses to archive a Codex thread or a terminal session that runs or waits without a pid', async () => {
    const t = await setup();
    const codexId = 'codex-0123abcd-0123-4567-89ab-0123456789ab';
    t.setExternals([
      stuck('blocked'),
      ext(codexId, '/work/proj-0', {
        kind: 'codex',
        pid: undefined,
        status: 'waiting',
        waitingFor: 'Approve a Codex action',
      }),
      ext('session-6', '/work/proj-0', { kind: 'codex', pid: undefined, status: 'busy' }),
      ext('session-7', '/work/proj-1', { pid: undefined, status: 'waiting' }),
    ]);
    // Several at once (multi-select): only the background session moves.
    expect(await t.setBucket(['session-5', codexId, 'session-6', 'session-7'], 'archived')).toEqual(
      {
        updated: 1,
        skipped: [
          { sessionId: codexId, reason: 'RUNNING' },
          { sessionId: 'session-6', reason: 'RUNNING' },
          { sessionId: 'session-7', reason: 'RUNNING' },
        ],
      },
    );
    expect(t.catalog.summary('session-6')?.bucket).toBe('active');
    expect(await t.ids({ kind: 'running' })).toContain('session-6');
    expect(await t.ids({ kind: 'needsYou' })).toEqual(
      expect.arrayContaining([codexId, 'session-5', 'session-7']),
    );
  });

  it('a Codex thread archived while idle comes back when it waits, without a pid', async () => {
    const t = await setup();
    const codex = (status: string) =>
      ext('session-6', '/work/proj-0', { kind: 'codex', pid: undefined, status });
    t.setExternals([codex('idle')]);
    expect(await t.setBucket(['session-6'], 'archived')).toEqual({ updated: 1, skipped: [] });
    t.buckets.unarchiveRunning([codex('waiting')]);
    expect(t.catalog.summary('session-6')?.bucket).toBe('active');
  });

  it.each<[string, Partial<ExternalSession>]>([
    ['state', { state: 'working' }],
    ['status', { status: 'waiting' }],
    ['waitingFor', { waitingFor: 'Answer a question' }],
    ['short id', { shortId: 'new456' }],
    ['start time (a restart)', { startedAt: BASE + 101 * DAY }],
  ])(
    'brings an archived pid-less background session back when its %s changes',
    async (_, change) => {
      const t = await setup();
      const blocked = stuck('blocked', { waitingFor: 'Approve a command' });
      t.setExternals([blocked]);
      expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
      t.buckets.unarchiveRunning([blocked]);
      expect(t.catalog.summary('session-5')?.bucket).toBe('archived');
      t.buckets.unarchiveRunning([{ ...blocked, ...change }]);
      expect(t.catalog.summary('session-5')?.bucket).toBe('active');
    },
  );

  it('re-archiving after an auto-unarchive remembers the new state, not the old one', async () => {
    const t = await setup();
    const rows = () =>
      t.db.raw
        .prepare('SELECT state FROM external_archives')
        .all()
        .map((r) => r.state);
    const blocked = stuck('blocked');
    const working = stuck('working');
    t.setExternals([blocked]);
    await t.setBucket(['session-5'], 'archived');
    expect(rows()).toHaveLength(1);
    t.setExternals([working]);
    t.buckets.unarchiveRunning([working]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('active');
    expect(rows()).toEqual([]); // the old archive is forgotten with the move back
    expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
    expect(rows()).toEqual([expect.stringContaining('working')]);
    t.buckets.unarchiveRunning([working]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('archived');
    t.buckets.unarchiveRunning([blocked]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('active');
  });

  it.each([
    ['its start time', BASE],
    ['no start time', 0],
  ])(
    'a pid-less chat archived before it was indexed (%s) stays archived when older history is indexed',
    async (_, startedAt) => {
      const t = await setup();
      const fresh = ext('fresh-1', '/work/proj-0', {
        kind: 'background',
        shortId: 'fre123',
        pid: undefined,
        state: 'working',
        startedAt,
      });
      t.setExternals([fresh]);
      expect(t.db.getSession('fresh-1')).toBeUndefined();
      expect(await t.setBucket(['fresh-1'], 'archived')).toEqual({ updated: 1, skipped: [] });
      // The index catches up with history written before the archive.
      const index = (lastModified: number) =>
        t.db.upsertSession(
          { sessionId: 'fresh-1', lastModified, summary: 'older history', cwd: fresh.cwd },
          'proj-0',
        );
      index(BASE + 50 * DAY);
      t.buckets.unarchiveRunning([fresh]);
      expect(t.catalog.summary('fresh-1')?.bucket).toBe('archived');
      // History written after it brings the chat back.
      index(BASE + 100 * DAY + 1);
      t.buckets.unarchiveRunning([fresh]);
      expect(t.catalog.summary('fresh-1')?.bucket).toBe('active');
    },
  );

  it('remembers an archived external record after reopening the database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-external-archive-'));
    const file = join(dir, 'threadgarden.db');
    let db = openDb(file);
    try {
      const t = await setup(12, 3, db);
      const stale = ext('session-5', '/work/proj-2', {
        kind: 'background',
        pid: undefined,
        shortId: 'old123',
        state: 'blocked',
      });
      t.setExternals([stale]);
      expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
      db.close();
      db = openDb(file);
      const catalog = new Catalog({ db, externals: () => [stale], ...opts });
      new Buckets({ db, catalog, emit: () => {} }).unarchiveRunning([stale]);
      expect(catalog.summary('session-5')?.bucket).toBe('archived');
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('brings an archived pid-less session back when its reported state or history advances', async () => {
    const t = await setup();
    const stale = ext('session-5', '/work/proj-2', {
      kind: 'background',
      shortId: 'old123',
      pid: undefined,
      state: 'blocked',
    });
    t.setExternals([stale]);
    expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
    t.buckets.unarchiveRunning([{ ...stale, state: 'working' }]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('active');
    expect(await t.setBucket(['session-5'], 'archived')).toEqual({ updated: 1, skipped: [] });
    t.db.upsertSession(
      {
        sessionId: 'session-5',
        lastModified: BASE + 1000 * DAY,
        summary: 'new activity',
        cwd: stale.cwd,
      },
      'proj-2',
    );
    t.buckets.unarchiveRunning([stale]);
    expect(t.catalog.summary('session-5')?.bucket).toBe('active');
  });

  it('unarchive returns the chats that came back', async () => {
    const t = await setup();
    await t.setBucket(['session-1'], 'archived');
    expect(t.db.unarchive(['session-1', 'session-2'])).toEqual(['session-1']);
    expect(t.db.unarchive(['session-1'])).toEqual([]);
  });
});

describe('buckets: chat.archiveOlder', () => {
  it('archives active chats older than N days in one go; skips live, waiting, unread and back-from-hold chats', async () => {
    // Sessions 0..11 are BASE + i minutes old; "now" puts the cut between 5 and 6.
    const t = await setup();
    t.setNow(BASE + 30 * DAY + 5.5 * 60_000);
    await t.setBucket(['session-0'], 'onHold');
    t.setLive([lc('session-1', '/work/proj-1', 'idle'), lc('session-2', '/work/proj-2', 'paused')]);
    t.setExternals([ext('session-3', '/work/proj-0', { status: 'waiting' })]);
    t.db.setTurnEnded('session-4', 1);
    t.db.raw
      .prepare(`INSERT INTO chat_buckets (session_id, back_at) VALUES ('session-5', 1)`)
      .run();
    t.events.length = 0;

    expect(await t.call('chat.archiveOlder', { olderThanDays: 30, dryRun: true })).toEqual({
      archived: 1,
    });
    expect(await t.ids({ kind: 'archived' })).toEqual([]);
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30 })).toEqual({ archived: 1 });
    // session-2 is paused (no process) and old: archived; the rest is skipped.
    expect(await t.ids({ kind: 'archived' })).toEqual(['session-2']);
    expect(t.catalog.summary('session-0')?.bucket).toBe('onHold');
    expect(t.events).toEqual([{ event: 'sessions.changed', data: { sessionIds: ['session-2'] } }]);
  });

  it('Ruling R35: pinned chats are skipped, in the count and the move', async () => {
    const t = await setup();
    t.setNow(BASE + 30 * DAY + 100 * 60_000); // everything is older
    await t.call('meta.update', { sessionId: 'session-0', pinned: true });
    await t.call('meta.update', { sessionId: 'session-7', pinned: true });
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30, dryRun: true })).toEqual({
      archived: 10,
    });
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30 })).toEqual({ archived: 10 });
    expect(await t.ids({ kind: 'active' })).toEqual(['session-7', 'session-0']);
    // Unpinned later, it can go with the next tidy-up.
    await t.call('meta.update', { sessionId: 'session-7', pinned: false });
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30 })).toEqual({ archived: 1 });
  });

  it('takes a group only when its coordinator and every thread are old and idle', async () => {
    const ended: string[][] = [];
    const t = await setup(12, 3, undefined, {
      rows: () => [
        { sessionId: 'session-9', coordinatorId: 'session-1' },
        { sessionId: 'session-0', coordinatorId: 'session-10' },
        { sessionId: 'session-2', coordinatorId: 'session-3' },
        { sessionId: 'session-4', coordinatorId: 'session-5' },
      ],
      isActive: (id) => id === 'session-2',
      stoppedWithoutChat: () => false,
      end: (ids) => ended.push([...ids]),
    });
    // 9 and 10 are recent, and 2 is working. Only 5 and its thread 4 can go.
    t.setNow(BASE + 30 * DAY + 5.5 * 60_000);
    const tidy = { olderThanDays: 30 };
    expect(await t.call('chat.archiveOlder', { ...tidy, dryRun: true })).toEqual({ archived: 2 });
    expect(ended).toEqual([]);
    expect(await t.call('chat.archiveOlder', tidy)).toEqual({ archived: 2 });
    expect(ended).toEqual([['session-4']]);
    expect((await t.ids({ kind: 'archived' })).sort()).toEqual(['session-4', 'session-5']);
  });

  it.each(['pinned', 'unread', 'on hold', 'back from hold', 'live'])(
    'keeps the entire group when a thread is %s',
    async (why) => {
      const ended: string[][] = [];
      const t = await setup(3, 1, undefined, {
        rows: () => [
          { sessionId: 'session-1', coordinatorId: 'session-0' },
          { sessionId: 'session-2', coordinatorId: 'session-0' },
        ],
        isActive: () => false,
        stoppedWithoutChat: () => false,
        end: (ids) => ended.push([...ids]),
      });
      t.setNow(BASE + 31 * DAY);
      if (why === 'pinned') await t.call('meta.update', { sessionId: 'session-2', pinned: true });
      if (why === 'unread') t.db.setTurnEnded('session-2', 1);
      if (why === 'on hold') await t.setBucket(['session-2'], 'onHold');
      if (why === 'back from hold') await t.setBucket(['session-2'], 'onHold', { holdUntil: BASE });
      if (why === 'live') t.setLive([lc('session-2', '/work/proj-0', 'idle')]);
      for (const dryRun of [true, false]) {
        expect(await t.call('chat.archiveOlder', { olderThanDays: 30, dryRun })).toEqual({
          archived: 0,
        });
      }
      expect(ended).toEqual([]);
      expect(await t.ids({ kind: 'archived' })).toEqual([]);
    },
  );

  it('one project, or the Active place without hidden projects', async () => {
    const t = await setup();
    t.setNow(BASE + 30 * DAY + 100 * 60_000); // everything is older
    t.db.setProjectHidden('/work/proj-2', true);
    t.catalog.invalidate();
    expect(
      await t.call('chat.archiveOlder', { olderThanDays: 30, projectId: '/work/proj-0' }),
    ).toEqual({ archived: 4 });
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30 })).toEqual({ archived: 4 });
    expect(
      await t.ids({ kind: 'project', projectId: '/work/proj-2', include: ['archived'] }),
    ).toEqual(['session-11', 'session-8', 'session-5', 'session-2']);
    expect(await t.ids({ kind: 'project', projectId: '/work/proj-2' })).toHaveLength(4);
    expect((await t.call('places.counts')).archived).toBe(8);
    expect(await t.call('chat.archiveOlder', { olderThanDays: 30 })).toEqual({ archived: 0 });
  });
});

describe('buckets: persistence', () => {
  it('buckets, holds and back-from-hold survive a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-buckets-'));
    try {
      const file = join(dir, 'threadgarden.db');
      const first = await setup(12, 3, openDb(file));
      await first.setBucket(['session-1'], 'archived');
      await first.setBucket(['session-2'], 'onHold', {
        holdUntil: BASE + 200 * DAY,
        holdNote: 'n',
      });
      await first.setBucket(['session-3'], 'onHold', { holdUntil: BASE });
      first.db.close();
      const again = await setup(12, 3, openDb(file));
      expect(again.catalog.summaries(['session-1', 'session-2', 'session-3'])).toMatchObject([
        { bucket: 'archived' },
        { bucket: 'onHold', holdUntil: BASE + 200 * DAY, holdNote: 'n' },
        { bucket: 'active', backFromHold: true },
      ]);
      again.db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('buckets: review fixes', () => {
  it('archived title matches never crowd out a weaker active match in search.quick', async () => {
    const t = await setup();
    const archived = ['session-1', 'session-2', 'session-3', 'session-4', 'session-5'];
    for (const id of archived) {
      await t.call('meta.update', { sessionId: id, customTitle: 'flux capacitor' });
    }
    await t.call('meta.update', {
      sessionId: 'session-6',
      customTitle: 'notes on the flux of a big capacitor',
    });
    await t.setBucket(archived, 'archived');
    const hits = (await t.call('search.quick', { query: 'flux capacitor', limit: 3 }))
      .items as Any[];
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ sessionId: 'session-6' });
    expect(hits[0]).not.toHaveProperty('archived');
    for (const h of hits.slice(1)) expect(h.archived).toBe(true);
  });

  it('archived full-text matches never crowd out an active one in search.quick', async () => {
    const t = await setup();
    const archived = ['session-1', 'session-2', 'session-3', 'session-4', 'session-5'];
    for (const id of archived) t.db.setFts(id, 'zygomorphic zygomorphic zygomorphic');
    t.db.setFts('session-6', `${'filler words here '.repeat(200)} zygomorphic`);
    await t.setBucket(archived, 'archived');
    const hits = (await t.call('search.quick', { query: 'zygomorphic', limit: 2 })).items as Any[];
    expect(hits.map((h) => [h.sessionId, h.archived ?? false])).toEqual([
      ['session-6', false],
      [expect.any(String), true],
    ]);
  });

  it('Ruling R32: archiving a chat marks it seen, so it leaves Needs you', async () => {
    const t = await setup();
    t.db.setTurnEnded('session-1', 10);
    t.db.setTurnEnded('session-2', 20);
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-2', 'session-1']);
    expect((await t.call('places.counts')).needsYou).toBe(2);
    await t.setBucket(['session-1'], 'archived');
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-2']);
    expect((await t.call('places.counts')).needsYou).toBe(1);
    expect(t.catalog.summary('session-1')).toMatchObject({ bucket: 'archived', unread: false });
    // On hold does not: the chat stays unread.
    await t.setBucket(['session-2'], 'onHold');
    expect(t.catalog.summary('session-2')?.unread).toBe(true);
    // An archived chat that really waits on the user still shows under Needs you.
    await t.setBucket(['session-3'], 'archived');
    t.setExternals([ext('session-3', '/work/proj-0', { status: 'waiting' })]);
    expect(await t.ids({ kind: 'needsYou' })).toEqual(['session-3', 'session-2']);
  });

  it('a hold that ends while the chat works or waits is not announced', async () => {
    const t = await setup();
    const now = BASE + 100 * DAY;
    await t.setBucket(['session-1', 'session-2', 'session-3'], 'onHold', {
      holdUntil: now + 1000,
    });
    t.setLive([lc('session-1', '/work/proj-1', 'working')]);
    t.setExternals([ext('session-2', '/work/proj-2', { status: 'waiting' })]);
    t.events.length = 0;
    t.setNow(now + 2000);
    t.buckets.sweepHolds();
    expect(t.events).toEqual([
      {
        event: 'sessions.changed',
        data: { sessionIds: ['session-1', 'session-2', 'session-3'] },
      },
      {
        event: 'chatBackFromHold',
        data: { sessionId: 'session-3', title: expect.any(String), projectName: 'proj-0' },
      },
    ]);
  });
});
