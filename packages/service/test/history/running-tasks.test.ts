/**
 * Ruling R29: a live Threadgarden chat with running background tasks (agents,
 * processes) counts as Running even while its turn is idle.
 */
import { describe, expect, it } from 'vitest';
import type { ChatStatus } from '@threadgarden/protocol';
import { Catalog, type LiveChat } from '../../src/history/catalog.js';
import type { ExternalSession } from '../../src/external/poller.js';
import { openDb } from '../../src/history/db.js';
import { Indexer } from '../../src/history/indexer.js';
import { createQuickSearch } from '../../src/history/search.js';
import { registerHistoryHandlers } from '../../src/server/handlers/history.js';
import { Router } from '../../src/server/router.js';
import { generateCorpus } from '../../src/testing/corpus.js';

const opts = { platform: 'linux' as const, gitCommonDir: () => null };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON results in tests
type Any = Record<string, any>;

const setup = async () => {
  const db = openDb(':memory:');
  const adapter = generateCorpus({ sessions: 12, projects: 3, bigSessionMessages: 0 });
  await new Indexer(adapter, db, () => {}, opts).fullSync();
  let live: LiveChat[] = [];
  let externals: ExternalSession[] = [];
  const catalog = new Catalog({
    db,
    live: { list: () => live },
    externals: () => externals,
    ...opts,
  });
  const router = new Router();
  registerHistoryHandlers(router, { db, catalog, quickSearch: createQuickSearch(db, catalog) });
  const call = async (method: string, params: unknown = {}): Promise<Any> => {
    const r = await router.dispatch({ id: 1, method, params } as never, {
      clientId: 'c',
      origin: 'local',
    });
    if ('error' in r) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.result as Any;
  };
  const running = async (query?: string): Promise<Any[]> =>
    (
      await call('sessions.list', {
        place: { kind: 'running' },
        limit: 50,
        ...(query ? { query } : {}),
      })
    ).items;
  return {
    db,
    catalog,
    call,
    running,
    setLive: (l: LiveChat[]) => (live = l),
    setExternals: (e: ExternalSession[]) => (externals = e),
  };
};

const lc = (
  sessionId: string,
  cwd: string,
  status: ChatStatus,
  extra: Partial<LiveChat> = {},
): LiveChat => ({ sessionId, cwd, status, live: status !== 'paused', ...extra });

/** The pair's row in the full list. */
const row = async (t: Awaited<ReturnType<typeof setup>>, id: string): Promise<Any | undefined> =>
  (await t.call('sessions.list', { place: { kind: 'all' }, limit: 50 })).items.find(
    (s: Any) => s.sessionId === id,
  );

describe('Running place with background tasks (R29)', () => {
  it.each(['idle', 'working'] as const)(
    'counts both members once with a %s peer, keeping native summaries separate',
    async (status) => {
      const t = await setup();
      t.db.switchAgent('session-3', 'session-0');
      t.setLive([
        lc('session-0', '/work/proj-0', 'idle', { runningTasks: 1, backgroundAgents: 1 }),
        lc('session-3', '/work/proj-0', status, { runningTasks: 2, backgroundAgents: 1 }),
      ]);
      expect(await t.running()).toMatchObject([
        { sessionId: 'session-0', status, runningTasks: 3, backgroundAgents: 2 },
      ]);
      expect(t.catalog.summaries(['session-0', 'session-3']).map((s) => s.runningTasks)).toEqual([
        1, 2,
      ]);
      t.db.close();
    },
  );

  it('keeps a failed member’s row when its idle peer only has tasks', async () => {
    const t = await setup();
    t.db.switchAgent('session-3', 'session-0');
    t.setLive([
      { ...lc('session-0', '/work/proj-0', 'failed'), live: false },
      lc('session-3', '/work/proj-0', 'idle', { runningTasks: 2 }),
    ]);
    expect(await row(t, 'session-0')).toMatchObject({ status: 'failed' });
    t.db.close();
  });

  it('keeps a member running in a terminal listed when its idle peer only has tasks', async () => {
    const t = await setup();
    t.db.switchAgent('session-3', 'session-0');
    t.setLive([lc('session-3', '/work/proj-0', 'idle', { runningTasks: 2 })]);
    t.setExternals([
      {
        sessionId: 'session-0',
        cwd: '/work/proj-0',
        kind: 'interactive',
        startedAt: 1,
        pid: 7,
        raw: {},
        status: 'busy',
      },
    ]);
    expect(await row(t, 'session-0')).toMatchObject({ external: expect.anything() });
    t.db.close();
  });

  it('lists an idle live chat with running tasks under Running, its status still idle', async () => {
    const t = await setup();
    t.setLive([
      lc('session-0', '/work/proj-0', 'idle', { runningTasks: 1 }), // a dev server
      lc('session-1', '/work/proj-1', 'working'),
      lc('session-2', '/work/proj-2', 'needsYou', { waitingFor: 'Allow Bash', runningTasks: 2 }),
      lc('session-3', '/work/proj-0', 'idle'), // nothing running
    ]);
    const items = await t.running();
    // Display order stays needs-you → working → idle.
    expect(items.map((i) => [i.sessionId, i.status, i.runningTasks])).toEqual([
      ['session-2', 'needsYou', 2],
      ['session-1', 'working', undefined],
      ['session-0', 'idle', 1],
    ]);
    expect((await t.call('places.counts')).running).toBe(3);
    const projects = (await t.call('projects.list')) as unknown as Any[];
    const byId = new Map(projects.map((p) => [p.projectId, p.counts.running]));
    expect(byId.get('/work/proj-0')).toBe(1);
    expect(byId.get('/work/proj-1')).toBe(1);
    expect(byId.get('/work/proj-2')).toBe(1);
    // Every summary of the chat carries the count (the chat list's badge).
    expect(t.catalog.summary('session-0')).toMatchObject({ status: 'idle', runningTasks: 1 });
    expect(t.catalog.summary('session-3')).not.toHaveProperty('runningTasks');
    const all = (await t.call('sessions.list', { place: { kind: 'all' }, limit: 50 })).items;
    expect(all.find((i: Any) => i.sessionId === 'session-0')).toMatchObject({ runningTasks: 1 });
    // Queries in Running see it too.
    const title = t.catalog.summary('session-0')!.title;
    expect((await t.running(title)).map((i) => i.sessionId)).toContain('session-0');
  });

  it('summaries say how many of the running tasks are background agents', async () => {
    const t = await setup();
    t.setLive([
      lc('session-0', '/work/proj-0', 'idle', { runningTasks: 2, backgroundAgents: 1 }),
      lc('session-1', '/work/proj-1', 'idle', { runningTasks: 1 }), // a dev server
    ]);
    expect(t.catalog.summary('session-0')).toMatchObject({ runningTasks: 2, backgroundAgents: 1 });
    expect(t.catalog.summary('session-1')).not.toHaveProperty('backgroundAgents');
    const running = await t.running();
    expect(running.find((i) => i.sessionId === 'session-0')).toMatchObject({ backgroundAgents: 1 });
  });

  it('a chat without a process does not count, whatever it last reported', async () => {
    const t = await setup();
    t.setLive([
      lc('session-0', '/work/proj-0', 'paused', { runningTasks: 1 }),
      { ...lc('session-1', '/work/proj-1', 'failed', { runningTasks: 1 }), live: false },
    ]);
    expect(await t.running()).toEqual([]);
    expect((await t.call('places.counts')).running).toBe(0);
    expect(t.catalog.summary('session-0')).not.toHaveProperty('runningTasks');
  });

  it('the chat leaves Running when its last task ends', async () => {
    const t = await setup();
    t.setLive([lc('session-0', '/work/proj-0', 'idle', { runningTasks: 1 })]);
    expect((await t.running()).map((i) => i.sessionId)).toEqual(['session-0']);
    t.setLive([lc('session-0', '/work/proj-0', 'idle')]);
    expect(await t.running()).toEqual([]);
    expect((await t.call('places.counts')).running).toBe(0);
  });
});
