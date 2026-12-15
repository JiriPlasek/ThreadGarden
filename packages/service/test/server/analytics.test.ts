/**
 * v1.3 analytics (design §4) through the real service wiring: the indexer
 * gathers statistics from the fake SDK, `analytics.get` aggregates them, and
 * a service upgraded from a version without statistics backfills them.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, STATS_TABLES } from '../../src/history/db.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { generateCorpus } from '../../src/testing/corpus.js';
import type { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { TestClient, eventually } from '../e2e/ws-client.js';

let dir: string;
let svc: ServiceHandle | undefined;
let client: TestClient | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-analytics-'));
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  await svc?.close();
  svc = undefined;
  await rm(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON results in tests
type Any = Record<string, any>;

const SESSIONS = 30;

const start = async (adapter: FakeAdapter) => {
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    sessionEnv: { PATH: '/usr/bin' },
    installSignalHandlers: false,
  });
  client = await TestClient.connect(svc.port, svc.token);
  const c = client;
  await eventually(async () => (await c.call<Any>('places.counts', {})).active >= SESSIONS);
  return c;
};

const corpus = () =>
  generateCorpus({
    sessions: SESSIONS,
    projects: 3,
    bigSessionMessages: 0,
    recent: { now: Date.now(), days: 20 },
  });

describe('analytics by topic', () => {
  it('opening Analytics asks nothing; turned on, the chats are sorted and the rows add up', async () => {
    const adapter = corpus();
    adapter.oneShotReply = async (o) => {
      const { chats } = JSON.parse(o.prompt) as { chats: { n: number }[] };
      const topics = chats.map((c) => [c.n, c.n % 3 === 0 ? 'docs' : 'bug']);
      return JSON.stringify({ topics: Object.fromEntries(topics) });
    };
    const c = await start(adapter);
    const gathered = await eventually<Any>(async () => {
      const a = await c.call<Any>('analytics.get', { range: 'all' });
      return a.pending === 0 && a.kpis.chats === SESSIONS ? a : null;
    });
    expect(gathered.byTopic).toMatchObject({ enabled: false, sorted: 0, total: 0, rows: [] });
    expect(adapter.oneShots).toHaveLength(0);

    await c.call('analytics.setTopics', { enabled: true });
    const r = await eventually<Any>(async () => {
      const a = await c.call<Any>('analytics.get', { range: 'all' });
      return a.byTopic.sorted === SESSIONS ? a : null;
    });
    expect(r.byTopic).toMatchObject({ enabled: true, total: SESSIONS, waiting: 0 });
    const names = r.byTopic.rows.map((x: Any) => x.name).sort();
    expect(names).toEqual(['Bug fixes', 'Docs and writing']);
    const sum = (k: string) => r.byTopic.rows.reduce((n: number, x: Any) => n + x[k], 0);
    expect(sum('chats')).toBe(r.kpis.chats);
    expect(sum('tokens')).toBe(r.kpis.tokens);
    expect(sum('costUsd')).toBeCloseTo(r.kpis.estimatedCostUsd, 9);
    // Two calls for 30 chats, each with the chats' own words, the newest chat's first.
    expect(adapter.oneShots).toHaveLength(2);
    const newest = [...adapter.sessions.values()].at(-1)!;
    const text = (newest.messages[0]!.message as { content: string }).content;
    expect(adapter.oneShots[0]!.prompt).toContain(text.slice(0, 40));

    await c.call('analytics.setTopics', { enabled: false });
    const off = await c.call<Any>('analytics.get', { range: 'all' });
    expect(off.byTopic).toMatchObject({ enabled: false, rows: [] });
  });
});

describe('analytics.get', () => {
  it('aggregates what the indexer gathered', async () => {
    const adapter = corpus();
    const c = await start(adapter);
    const total = [...adapter.sessions.values()].reduce((n, s) => n + s.messages.length, 0);
    const r: Any = await eventually<Any>(async () => {
      const a = await c.call<Any>('analytics.get', { range: '30d' });
      return a.kpis.messages === total && a.pending === 0 ? a : null;
    });
    expect(r.kpis.chats).toBe(SESSIONS);
    expect(r.activity).toHaveLength(30);
    expect(r.projects.map((p: Any) => p.name).sort()).toEqual(['proj-0', 'proj-1', 'proj-2']);
    expect(r.tools.length).toBeGreaterThan(0);
    expect(r.tokens.models.length).toBeGreaterThan(0);
    expect(r.pending).toBe(0);

    // Project ids are platform paths: take proj-1's from the answer.
    const projectId = r.projects.find((p: Any) => p.name === 'proj-1').projectId as string;
    const one = await c.call<Any>('analytics.get', { range: 'all', projectId });
    expect(one.projects).toEqual([expect.objectContaining({ projectId, name: 'proj-1' })]);
    expect(one.kpis.chats).toBe(SESSIONS / 3);
    expect(one).not.toHaveProperty('details');
    const detailed = await c.call<Any>('analytics.get', {
      range: 'all',
      projectId,
      detailed: true,
    });
    expect(detailed.details.chats).toHaveLength(SESSIONS / 3);
    expect(detailed.details.runtimes).toMatchObject([
      { runtime: 'claude', chats: SESSIONS / 3, tokens: one.kpis.tokens },
    ]);
    expect(detailed.details.chats.every((chat: Any) => chat.projectId === projectId)).toBe(true);
    expect(adapter.oneShots).toHaveLength(0);
  });

  it('rejects an unknown range', async () => {
    const c = await start(corpus());
    const r = await c.raw('analytics.get', { range: '14d' });
    expect(r.error?.code).toBe('INVALID_PARAMS');
  });

  it('a service upgraded from before statistics backfills them in the background', async () => {
    const adapter = corpus();
    await start(adapter);
    await client?.close();
    client = undefined;
    await svc?.close();
    svc = undefined;
    // What an older Threadgarden left: the same index without statistics.
    const db = openDb(join(dir, 'data', 'threadgarden.db'));
    for (const t of STATS_TABLES) {
      db.raw.exec(`DELETE FROM ${t}`);
    }
    db.close();

    const c = await start(adapter);
    const r: Any = await eventually<Any>(async () => {
      const a = await c.call<Any>('analytics.get', { range: '30d' });
      return a.pending === 0 && a.kpis.chats === SESSIONS ? a : null;
    });
    expect(r.kpis.chats).toBe(SESSIONS);
  });
});
