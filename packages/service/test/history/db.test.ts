import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Db, openDb, SORT_AT_AHEAD_MS } from '../../src/history/db.js';
import { migrate } from '../../src/history/migrations.js';
import type { SDKSessionInfo } from '../../src/sdk/adapter.js';

const tables = (db: ReturnType<typeof openDb>): string[] =>
  (
    db.raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as {
      name: string;
    }[]
  ).map((r) => r.name);

const info = (id: string, over: Partial<SDKSessionInfo> = {}): SDKSessionInfo => ({
  sessionId: id,
  summary: 's',
  lastModified: 100,
  fileSize: 10,
  ...over,
});

describe('migrations', () => {
  it('create all tables idempotently', () => {
    const db = openDb(':memory:');
    migrate(db.raw);
    migrate(db.raw);
    const names = tables(db);
    for (const t of [
      'sessions',
      'projects',
      'messages_fts',
      'meta',
      'drafts',
      'live_sessions',
      'settings',
      'ui_state',
    ]) {
      expect(names).toContain(t);
    }
    db.close();
  });

  it('re-creates external_archives when another build used its step number first', () => {
    // A parallel branch appended its own step at the same index: the database is
    // at (or past) that version, but the table this build reads was never made.
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    raw.exec('DROP TABLE external_archives');
    const { user_version: version } = raw.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    raw.exec(`PRAGMA user_version = ${version + 1}`);
    migrate(raw);
    const db = new Db(raw);
    expect(tables(db)).toContain('external_archives');
    db.upsertSession(info('s1'), 'p');
    db.setBucket(['s1'], 'archived', {}, 1, new Map([['s1', { state: '[]', activityAt: 5 }]]));
    expect(db.externalArchiveOf('s1')).toEqual({ state: '[]', activityAt: 5, lastModified: 100 });
    db.close();
  });

  it("makes the topic tables when another branch's step took their number", () => {
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    raw.exec('DROP TABLE chat_topics; DROP TABLE topic_sorting');
    migrate(raw);
    const db = new Db(raw);
    expect(db.topicSorting()).toEqual({ enabled: false, failures: 0, retryAt: 0, reason: null });
    db.setTopicSorting({ enabled: true, failures: 2, retryAt: 9, reason: 'limit' });
    expect(db.topicSorting()).toEqual({ enabled: true, failures: 2, retryAt: 9, reason: 'limit' });
    db.upsertSession(info('s1'), 'p');
    db.markIndexed(info('s1'));
    db.setTopics(1, [{ sessionId: 's1', topic: null, failures: 1, retryAt: 5 }]);
    expect(db.unsortedChats(1, 5)).toEqual([
      expect.objectContaining({ sessionId: 's1', failures: 1, retryAt: 5 }),
    ]);
    db.setTopics(1, [{ sessionId: 's1', topic: 'bug' }]);
    expect(db.unsortedChats(1, 5)).toEqual([]);
    migrate(raw); // again: nothing is lost
    expect(db.topicsOf(1)).toEqual(new Map([['s1', 'bug']]));
    db.close();
  });

  it.each(['auto_resumes', 'chat_loops', 'ended_jobs'])(
    'creates %s whichever branch took its step',
    (table) => {
      const raw = new DatabaseSync(':memory:');
      migrate(raw);
      const { user_version: version } = raw.prepare('PRAGMA user_version').get() as {
        user_version: number;
      };
      for (const at of [version - 1, version, version + 1]) {
        raw.exec(`DROP TABLE ${table}; PRAGMA user_version = ${at}`);
        migrate(raw);
        expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
      raw.close();
    },
  );

  it('on upgrade, notifyOnFinish starts as the stored notifications setting (v1.1)', () => {
    /** A database as v1.1 found it: the first three steps, `notifications` maybe stored. */
    const before = (notifications: string | undefined) => {
      const raw = new DatabaseSync(':memory:');
      migrate(raw);
      raw.exec('DELETE FROM settings');
      raw.exec('PRAGMA user_version = 3');
      if (notifications !== undefined) {
        raw
          .prepare("INSERT INTO settings (key, json) VALUES ('notifications', ?)")
          .run(notifications);
      }
      migrate(raw);
      return new Db(raw);
    };
    // A user who silenced Threadgarden stays silenced…
    const silenced = before('false');
    expect(silenced.getSettings()).toMatchObject({ notifications: false, notifyOnFinish: false });
    // …and from then on the two settings are independent.
    silenced.patchSettings({ notifications: true });
    expect(silenced.getSettings()).toMatchObject({ notifications: true, notifyOnFinish: false });
    expect(before('true').getSettings().notifyOnFinish).toBe(true);
    expect(before(undefined).getSettings().notifyOnFinish).toBe(true);
    // A stored value that is not a boolean is not copied (it would void every setting).
    expect(before('"loud"').getSettings().notifyOnFinish).toBe(true);
    // A new install: turning notifications off later leaves notifyOnFinish alone.
    const fresh = openDb(':memory:');
    fresh.patchSettings({ notifications: false });
    expect(fresh.getSettings()).toMatchObject({ notifications: false, notifyOnFinish: true });
  });
});

describe('Db settings', () => {
  const store = (db: Db, key: string, json: string): void => {
    db.raw
      .prepare(
        'INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json',
      )
      .run(key, json);
  };

  it('an invalid stored value falls back to its own default, never voiding the others', () => {
    const db = openDb(':memory:');
    db.patchSettings({ notifications: false, idleReclaimMinutes: 3, accent: 'teal' });
    store(db, 'theme', '"purple"');
    store(db, 'enterToSend', 'not json');
    store(db, 'darkStyle', '"oled-ultra"');
    store(db, 'codeFont', '{"family":1}');
    store(db, 'retired', '"setting from an older Threadgarden"');
    const s = db.getSettings();
    expect(s).toMatchObject({
      notifications: false,
      idleReclaimMinutes: 3,
      accent: 'teal',
      theme: 'system',
      enterToSend: true,
      darkStyle: 'default',
      codeFont: null,
    });
    expect(s).not.toHaveProperty('retired');
    db.close();
  });

  it('stores the v1.3 appearance settings, defaulting to today’s look', () => {
    const db = openDb(':memory:');
    expect(db.getSettings()).toMatchObject({
      accent: 'graphite',
      darkStyle: 'default',
      lightStyle: 'default',
      uiFont: 'inter',
      codeFont: null,
    });
    const after = db.patchSettings({
      accent: 'violet',
      darkStyle: 'midnight',
      lightStyle: 'warm',
      uiFont: 'system',
      codeFont: 'Fira Code',
    });
    expect(after).toMatchObject({
      accent: 'violet',
      darkStyle: 'midnight',
      lightStyle: 'warm',
      uiFont: 'system',
      codeFont: 'Fira Code',
    });
    expect(db.patchSettings({ codeFont: null }).codeFont).toBeNull();
    db.close();
  });

  it('stores a named theme, and reads one it does not know as the default style', () => {
    const db = openDb(':memory:');
    expect(
      db.patchSettings({ darkStyle: 'tokyo-night', lightStyle: 'github-light' }),
    ).toMatchObject({ darkStyle: 'tokyo-night', lightStyle: 'github-light' });
    // Stored by a newer Threadgarden.
    store(db, 'lightStyle', '"rose-pine-dawn"');
    expect(db.getSettings()).toMatchObject({ darkStyle: 'tokyo-night', lightStyle: 'default' });
    db.close();
  });

  it('sanitises a code font stored by hand', () => {
    const db = openDb(':memory:');
    store(db, 'codeFont', JSON.stringify('Fira"; } * { color: red'));
    expect(db.getSettings().codeFont).toBe('Fira color red');
    db.close();
  });
});

describe('Db', () => {
  it('searchFts finds substring "arit" in "parity"', () => {
    const db = openDb(':memory:');
    db.setFts('a', 'we checked the parity of the counter');
    db.setFts('b', 'nothing relevant here at all');
    const hits = db.searchFts('arit', 10);
    expect(hits.map((h) => h.sessionId)).toEqual(['a']);
    expect(hits[0]?.snippet).toContain('parity');
    db.close();
  });

  it('searchFts treats quotes and operators literally and ignores too-short queries', () => {
    const db = openDb(':memory:');
    db.setFts('a', 'say "hello" AND goodbye');
    expect(db.searchFts('"hello"', 5)).toHaveLength(1);
    expect(db.searchFts('ab', 5)).toEqual([]);
    db.close();
  });

  it('setFts replaces earlier text and returns one hit per session', () => {
    const db = openDb(':memory:');
    db.setFts('a', 'alpha beta gamma '.repeat(20_000));
    expect(db.searchFts('alpha', 10)).toHaveLength(1);
    db.setFts('a', 'delta');
    expect(db.searchFts('alpha', 10)).toEqual([]);
    db.close();
  });

  it('needsReindex follows markIndexed and upsert keeps indexed marks', () => {
    const db = openDb(':memory:');
    const i = info('a');
    expect(db.needsReindex(i)).toBe(true);
    db.upsertSession(i, 'p');
    expect(db.needsReindex(i)).toBe(true);
    db.markIndexed(i);
    db.upsertSession(i, 'p');
    expect(db.needsReindex(i)).toBe(false);
    expect(db.needsReindex(info('a', { lastModified: 101 }))).toBe(true);
    expect(db.needsReindex(info('a', { fileSize: 11 }))).toBe(true);
    db.close();
  });

  it('lists sessions newest first with cursor paging and filters', () => {
    const db = openDb(':memory:');
    for (let n = 0; n < 5; n++)
      db.upsertSession(info(`s${n}`, { lastModified: n }), n < 3 ? 'p1' : 'p2');
    const first = db.listSessions({}, 2, undefined);
    expect(first.items.map((s) => s.sessionId)).toEqual(['s4', 's3']);
    const second = db.listSessions({}, 2, first.nextCursor);
    expect(second.items.map((s) => s.sessionId)).toEqual(['s2', 's1']);
    const last = db.listSessions({}, 2, second.nextCursor);
    expect(last.items.map((s) => s.sessionId)).toEqual(['s0']);
    expect(last.nextCursor).toBeUndefined();
    expect(db.listSessions({ projectId: 'p2' }, 10, undefined).items).toHaveLength(2);
    expect(
      db.listSessions({ ids: ['s0', 's4'] }, 10, undefined).items.map((s) => s.sessionId),
    ).toEqual(['s4', 's0']);
    db.close();
  });

  it('stores meta, drafts, settings, ui state and live sessions', () => {
    const db = openDb(':memory:');
    db.upsertSession(info('a'), 'p');
    db.setCustomTitle('a', 'Mine');
    db.setSessionPinned('a', true);
    expect(db.getSession('a')).toMatchObject({ customTitle: 'Mine', pinned: true });
    db.setCustomTitle('a', null);
    expect(db.getSession('a')?.customTitle).toBeNull();

    db.setDraft('k', 'hello', [], 5);
    expect(db.getDraft('k')).toEqual({ text: 'hello', images: [], updatedAt: 5 });
    const image = { mediaType: 'image/png', data: 'AAAA', number: 2 };
    db.setDraft('k', '[Image #2]', [image], 6);
    expect(db.getDraft('k')).toEqual({ text: '[Image #2]', images: [image], updatedAt: 6 });
    db.deleteDraft('k');
    expect(db.getDraft('k')).toBeUndefined();

    expect(db.getSettings().idleReclaimMinutes).toBe(15);
    db.patchSettings({ idleReclaimMinutes: 3 });
    expect(db.getSettings()).toMatchObject({ idleReclaimMinutes: 3, theme: 'system' });

    db.setUiState('x', { a: 1 });
    expect(db.getUiState('x')).toEqual({ a: 1 });
    expect(db.getUiState('nope')).toBeUndefined();

    db.markLive('a', '/w');
    expect(db.listLive()).toEqual([{ sessionId: 'a', cwd: '/w' }]);
    db.markEnded('a');
    expect(db.listLive()).toEqual([]);
    db.close();
  });

  it('a rebuild discards staged rows orphaned by a crash', () => {
    const db = openDb(':memory:');
    db.setFts('a', 'original zebra text');
    // crash leftovers: rows staged under the next generation, never committed
    db.raw
      .prepare('INSERT INTO messages_fts (session_id, text) VALUES (?, ?)')
      .run('a#2', 'orphan giraffe');
    expect(db.searchFts('giraffe', 5)).toEqual([]);
    const stage = db.stageFts('a');
    db.addFtsChunk(stage.key, 'fresh walrus text');
    db.commitFts('a', stage.gen);
    expect(db.searchFts('walrus', 5)).toHaveLength(1);
    expect(db.searchFts('giraffe', 5)).toEqual([]);
    expect(db.searchFts('zebra', 5)).toEqual([]);
    db.setFts('a', 'second walrus');
    const n = db.raw
      .prepare("SELECT count(*) AS n FROM messages_fts WHERE session_id LIKE 'a#%'")
      .get();
    expect(n?.n).toBe(1);
    db.close();
  });
});

// ── v1.2 C1: chat titles ──

describe('sent image numbers', () => {
  it('keeps the tag number of each image a message was sent with, by message uuid', () => {
    const db = openDb(':memory:');
    expect(db.imageNumbers('u1')).toBeUndefined();
    db.setImageNumbers('s1', 'u1', [2, 5]);
    expect(db.imageNumbers('u1')).toEqual([2, 5]);
    db.setImageNumbers('s1', 'u1', [3]);
    expect(db.imageNumbers('u1')).toEqual([3]);
    db.close();
  });
});

describe('context windows', () => {
  it("a chat's own size first, else its model's; the latest report wins", () => {
    const db = openDb(':memory:');
    expect(db.contextWindow('s1', 'claude-a')).toBeUndefined();
    db.setContextWindow('s1', 'claude-a', 200_000);
    expect(db.contextWindow('s1', 'claude-a')).toBe(200_000);
    // Another chat on the same model borrows its size.
    expect(db.contextWindow('s2', 'claude-a')).toBe(200_000);
    expect(db.contextWindow('s2', undefined)).toBeUndefined();
    db.setContextWindow('s2', 'claude-a', 1_000_000);
    expect(db.contextWindow('s2', 'claude-a')).toBe(1_000_000);
    expect(db.contextWindow('s1', 'claude-a')).toBe(200_000);
    expect(db.contextWindow('s3', 'claude-a')).toBe(1_000_000);
    // Without the model, only the chat's own size.
    db.setContextWindow('s4', undefined, 300_000);
    expect(db.contextWindow('s4', 'claude-b')).toBe(300_000);
    expect(db.contextWindow('s5', 'claude-b')).toBeUndefined();
    db.close();
  });
});

describe('chat permission modes', () => {
  it("a deleted chat's mode goes with it; the other chats keep theirs", () => {
    const db = openDb(':memory:');
    db.upsertSession(info('gone'), 'p');
    db.setPermissionMode('gone', 'auto');
    db.setPermissionMode('kept', 'plan');
    db.deleteSession('gone');
    expect(db.getPermissionMode('gone')).toBeUndefined();
    expect(db.getPermissionMode('kept')).toBe('plan');
    db.forgetPermissionMode('kept');
    expect(db.getPermissionMode('kept')).toBeUndefined();
    db.close();
  });
});

describe('v1.2 chat titles', () => {
  it('stores provisional and generated titles apart from the custom title', () => {
    const db = openDb(':memory:');
    expect(tables(db)).toContain('chat_titles');
    expect(db.metaOf('x')).toMatchObject({
      customTitle: null,
      autoTitle: null,
      generatedTitle: null,
    });
    db.setAutoTitle('x', 'Provisional');
    db.setGeneratedTitle('x', 'Generated');
    db.setCustomTitle('x', 'Custom');
    expect(db.metaOf('x')).toMatchObject({
      customTitle: 'Custom',
      autoTitle: 'Provisional',
      generatedTitle: 'Generated',
    });
    // Each write leaves the other fields alone.
    db.setAutoTitle('x', 'Provisional 2');
    expect(db.metaOf('x')).toMatchObject({
      autoTitle: 'Provisional 2',
      generatedTitle: 'Generated',
    });
    db.close();
  });

  it('session rows carry the Threadgarden titles (indexed or not yet)', () => {
    const db = openDb(':memory:');
    db.setAutoTitle('s1', 'Provisional');
    db.upsertSession(info('s1', { summary: 'first', firstPrompt: 'first' }), 'p');
    expect(db.getSession('s1')).toMatchObject({ autoTitle: 'Provisional', generatedTitle: null });
    db.setGeneratedTitle('s1', 'Generated');
    expect(db.listSessions({}, 10, undefined).items[0]).toMatchObject({
      autoTitle: 'Provisional',
      generatedTitle: 'Generated',
    });
    db.close();
  });

  it('upgrading a v1.2 B1 database keeps everything and adds the titles table', () => {
    const raw = new DatabaseSync(':memory:');
    migrate(raw, 5);
    raw.prepare("INSERT INTO meta (session_id, custom_title) VALUES ('s', 'Kept')").run();
    migrate(raw);
    const db = new Db(raw);
    expect(db.metaOf('s')).toMatchObject({ customTitle: 'Kept', autoTitle: null });
    db.close();
  });
});

describe('recentCwds (the push check before a shutdown)', () => {
  it('lists each directory once, newest activity first, with its newest session', () => {
    const db = openDb(':memory:');
    db.upsertSession(info('a1', { cwd: '/w/a', lastModified: 10 }), 'pa');
    db.upsertSession(info('b1', { cwd: '/w/b', lastModified: 20 }), 'pb');
    db.upsertSession(info('a2', { cwd: '/w/a', lastModified: 30 }), 'pa');
    db.upsertSession(info('c1', { cwd: '/w/c', lastModified: 5 }), 'pc');
    // A session without a known directory has nothing to check.
    db.upsertSession(info('n1', { lastModified: 99 }), 'pn');
    expect(db.recentCwds()).toEqual([
      { cwd: '/w/a', sessionId: 'a2' },
      { cwd: '/w/b', sessionId: 'b1' },
      { cwd: '/w/c', sessionId: 'c1' },
    ]);
    db.close();
  });

  it('is empty without sessions', () => {
    const db = openDb(':memory:');
    expect(db.recentCwds()).toEqual([]);
    db.close();
  });
});

it('advances manual title revisions atomically even for repeated values and nested transactions', () => {
  const db = openDb(':memory:');
  try {
    expect(db.titleRevision('c')).toBe(0);
    db.setCustomTitle('c', 'A');
    const first = db.titleRevision('c');
    db.raw.exec('BEGIN');
    db.setCustomTitle('c', 'A');
    expect(db.titleRevision('c')).toBe(first + 1);
    db.raw.exec('ROLLBACK');
    expect(db.titleRevision('c')).toBe(first);
    expect(db.metaOf('c').customTitle).toBe('A');
    db.setCustomTitle('c', null);
    expect(db.titleRevision('c')).toBe(first + 1);
  } finally {
    db.close();
  }
});

describe('sidebar order', () => {
  const page = (db: Db, cursor?: string, limit = 10) =>
    db.listSessions({}, limit, cursor, { order: 'sidebar' });
  const ids = (db: Db) => page(db, undefined, 100).items.map((r) => r.sessionId);

  it('starts a chat at its last change, then only raises it', () => {
    const db = openDb(':memory:');
    db.upsertSession(info('a', { lastModified: 1000 }), 'p');
    db.upsertSession(info('b', { lastModified: 2000 }), 'p');
    expect(ids(db)).toEqual(['b', 'a']);
    // Streamed output changes the transcript, not the order.
    db.upsertSession(info('a', { lastModified: 5000 }), 'p');
    expect(db.getSession('a')).toMatchObject({ lastModified: 5000, sortAt: 1000 });
    expect(db.raiseSortAt('a', 3000)).toBe(true);
    expect(db.raiseSortAt('a', 2500)).toBe(false);
    expect(db.getSession('a')?.sortAt).toBe(3000);
    expect(ids(db)).toEqual(['a', 'b']);
    db.close();
  });

  it('a turn end raises it, and seeing or answering never lowers it', () => {
    const db = openDb(':memory:');
    db.upsertSession(info('a', { lastModified: 1000 }), 'p');
    db.upsertSession(info('b', { lastModified: 2000 }), 'p');
    db.setTurnEnded('a', 3000);
    expect(ids(db)).toEqual(['a', 'b']);
    expect(db.markSeen('a', 3500)).toBe(true);
    expect(ids(db)).toEqual(['a', 'b']);
    expect(db.getSession('a')?.sortAt).toBe(3000);
    db.close();
  });

  it('keeps a chat not indexed yet, and its project once it is', () => {
    const db = openDb(':memory:');
    db.raiseSortAt('new', 700);
    expect(db.sortAtsOf(['new', 'unknown'])).toEqual(new Map([['new', 700]]));
    expect(ids(db)).toEqual([]); // no transcript yet: listed from the session host
    db.upsertProject({ projectId: 'p', path: '/p', displayName: 'p' });
    db.upsertSession(info('new', { lastModified: 100 }), 'p');
    expect(db.getSession('new')?.sortAt).toBe(700);
    expect(db.projectSortAts()).toEqual(new Map([['p', 700]]));
    expect(
      db.listSessions({ projectId: 'p' }, 10, undefined, { order: 'sidebar' }).items,
    ).toHaveLength(1);
    db.close();
  });

  it('pages by the sidebar key without gaps or repeats', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 25; i++) db.upsertSession(info(`s${i}`, { lastModified: i % 5 }), 'p');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const r = page(db, cursor, 4);
      seen.push(...r.items.map((s) => s.sessionId));
      cursor = r.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen.slice(0, 5)).toEqual(['s14', 's19', 's24', 's4', 's9']);
    db.close();
  });

  it('per project leaves away chats out, and a removed chat takes its order along', () => {
    const db = openDb(':memory:');
    db.upsertProject({ projectId: 'p', path: '/p', displayName: 'p' });
    db.upsertSession(info('a', { lastModified: 100 }), 'p');
    db.upsertSession(info('b', { lastModified: 200 }), 'p');
    expect(db.projectSortAts().get('p')).toBe(200);
    db.setMovedChat({ sessionId: 'b', state: 'away', peerMachineId: 'm', peerName: 'M', at: 1 });
    expect(db.projectSortAts().get('p')).toBe(100);
    db.deleteSession('a');
    expect(db.sortAtsOf(['a'])).toEqual(new Map());
    expect(db.projectSortAts().has('p')).toBe(false);
    db.close();
  });

  it('raises a chat to the last user message of its statistics (one typed elsewhere)', () => {
    const db = openDb(':memory:');
    db.upsertSession(info('s', { lastModified: 100 }), 'p');
    const stats = { firstAt: 5, lastAt: 900, days: [], hours: [], tools: [], agents: [] };
    expect(db.replaceStats('s', { ...stats, lastUserAt: 50 }, 1)).toBe(false);
    expect(db.replaceStats('s', { ...stats, lastUserAt: 800 }, 1)).toBe(true);
    expect(db.getSession('s')?.sortAt).toBe(800);
    // Settled, the reply that ended its last turn is a handoff; while a turn runs, not.
    const replied = { ...stats, lastUserAt: 800, lastReplyAt: 850 };
    expect(db.replaceStats('s', replied, 1, false)).toBe(false);
    expect(db.replaceStats('s', replied, 1)).toBe(true);
    expect(db.getSession('s')?.sortAt).toBe(850);
    db.close();
  });

  it('never takes a time ahead of the clock, so nothing climbs at each re-read', () => {
    let now = 10_000_000;
    const db = new Db(openDb(':memory:').raw, () => now);
    db.upsertSession(info('s', { lastModified: 100 }), 'p');
    expect(db.raiseSortAt('s', now + SORT_AT_AHEAD_MS)).toBe(true); // within the tolerance
    const ahead = { firstAt: 1, lastAt: 1, lastUserAt: now + 3_600_000 };
    const stats = { ...ahead, days: [], hours: [], tools: [], agents: [] };
    for (let i = 0; i < 3; i++) {
      now += 60_000; // re-read a minute later, each time
      expect(db.replaceStats('s', stats, 1)).toBe(false);
    }
    expect(db.getSession('s')?.sortAt).toBe(10_000_000 + SORT_AT_AHEAD_MS);
    // Later messages still move it.
    expect(db.raiseSortAt('s', now)).toBe(true);
    expect(db.getSession('s')?.sortAt).toBe(now);
    db.close();
  });
});

describe('sidebar order on upgrade', () => {
  /** A database of the version before `sidebar_order`, with chats indexed by it. */
  const before = (): DatabaseSync => {
    // The last step count without it: later steps may follow its own.
    const withoutOrder = (upTo: number): boolean => {
      const probe = new DatabaseSync(':memory:');
      migrate(probe, upTo);
      const has = tables(new Db(probe)).includes('sidebar_order');
      probe.close();
      return !has;
    };
    const probe = new DatabaseSync(':memory:');
    migrate(probe);
    let steps = (probe.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version;
    probe.close();
    while (!withoutOrder(steps)) steps--;
    const raw = new DatabaseSync(':memory:');
    migrate(raw, steps);
    expect(tables(new Db(raw))).not.toContain('sidebar_order');
    const day = 86_400_000;
    const now = 1_780_000_000_000;
    const add = raw.prepare(
      'INSERT INTO sessions (session_id, project_id, created_at, last_modified) VALUES (?, ?, ?, ?)',
    );
    // Created long ago, written to an hour ago (its statistics say so too).
    add.run('old-but-recent', 'p', now - 400 * day, now - 3_600_000);
    raw
      .prepare('INSERT INTO stats_sessions (session_id, version, last_at) VALUES (?, 1, ?)')
      .run('old-but-recent', now - 3_600_000);
    // Created last week, untouched since.
    add.run('new-but-idle', 'p', now - 7 * day, now - 7 * day + 60_000);
    // Never indexed (no statistics), its transcript changed yesterday.
    add.run('never-indexed', 'p', now - 90 * day, now - day);
    // Threadgarden saw its turn end after the transcript's last change.
    add.run('turn-ended', 'p', now - 30 * day, now - 3 * day);
    raw
      .prepare('INSERT INTO turn_state (session_id, last_turn_ended_at) VALUES (?, ?)')
      .run('turn-ended', now - 2 * day);
    return raw;
  };

  it('keeps a chat used recently near the top, whenever it was created', () => {
    const raw = before();
    migrate(raw);
    const db = new Db(raw);
    expect(
      db.listSessions({}, 10, undefined, { order: 'sidebar' }).items.map((r) => r.sessionId),
    ).toEqual(['old-but-recent', 'never-indexed', 'turn-ended', 'new-but-idle']);
    db.close();
  });

  it('creates and fills the table at open even when another step took its number', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-sidebar-order-'));
    const opened: Db[] = [];
    const open = (path: string): Db => {
      const db = openDb(path);
      opened.push(db);
      return db;
    };
    try {
      const path = join(dir, 'threadgarden.db');
      const raw = before();
      migrate(raw);
      // As if this step had run under the number of another branch's step: past it, no table.
      raw.exec('DROP TABLE sidebar_order');
      raw.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
      raw.close();
      const db = open(path);
      expect(tables(db)).toContain('sidebar_order');
      expect(db.listSessions({}, 10, undefined, { order: 'sidebar' }).items[0]?.sessionId).toBe(
        'old-but-recent',
      );
      // Rows an older Threadgarden indexed meanwhile are filled in at the next open, once.
      db.raw
        .prepare('INSERT INTO sessions (session_id, project_id, last_modified) VALUES (?, ?, ?)')
        .run('later', 'p', 1);
      db.raiseSortAt('old-but-recent', 1_790_000_000_000);
      // An older Threadgarden read a chat again (its statistics), recorded a turn
      // end, and deleted another chat, leaving its order row behind.
      db.raw
        .prepare('UPDATE stats_sessions SET last_at = ? WHERE session_id = ?')
        .run(1_790_000_000_100, 'old-but-recent');
      db.raw
        .prepare('INSERT INTO turn_state (session_id, last_turn_ended_at) VALUES (?, ?)')
        .run('new-but-idle', 1_790_000_000_200);
      db.raw.prepare('DELETE FROM sessions WHERE session_id = ?').run('never-indexed');
      db.raiseSortAt('never-indexed', 1_790_000_000_300);
      db.raiseSortAt('not-indexed-yet', 1_790_000_000_400); // a live chat's first message
      // ...and one turn end with a clock far ahead.
      db.raw
        .prepare('INSERT INTO turn_state (session_id, last_turn_ended_at) VALUES (?, ?)')
        .run('later', 4_000_000_000_000);
      db.close();
      const again = open(path);
      expect(again.sortAtsOf(['later', 'old-but-recent', 'new-but-idle'])).toEqual(
        new Map([
          ['later', 1], // the time ahead is not taken
          ['old-but-recent', 1_790_000_000_000], // read again by this build's rules instead
          ['new-but-idle', 1_790_000_000_200],
        ]),
      );
      const version = (db: Db) =>
        (
          db.raw
            .prepare('SELECT version FROM stats_sessions WHERE session_id = ?')
            .get('old-but-recent') as { version: number }
        ).version;
      expect(version(again)).toBe(0); // the backfill reads it again
      // The orphan no longer ranks its project; a chat not indexed yet keeps its row.
      expect(again.sortAtsOf(['never-indexed', 'not-indexed-yet'])).toEqual(
        new Map([['not-indexed-yet', 1_790_000_000_400]]),
      );
      // Once per change: the next open finds nothing to catch up with.
      again.replaceStats(
        'old-but-recent',
        { firstAt: 1, lastAt: 1_790_000_000_100, days: [], hours: [], tools: [], agents: [] },
        1,
      );
      again.close();
      const third = open(path);
      expect(version(third)).toBe(1);
      expect(third.sortAtsOf(['later'])).toEqual(new Map([['later', 1]]));
      third.close();
    } finally {
      for (const db of opened) if (db.raw.isOpen) db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('chat naming tables', () => {
  it('records failed attempts, and a deleted chat takes its naming schedule along', () => {
    const db = openDb(':memory:');
    try {
      db.upsertSession(info('c'), 'p');
      expect(db.titleFailure('c')).toBeUndefined();
      db.setTitleFailure('c', { failures: 1, retryAt: 10 });
      db.setTitleFailure('c', { failures: 2, retryAt: 20 });
      expect(db.titleFailure('c')).toEqual({ failures: 2, retryAt: 20 });
      db.setTitleCheck('c', { userId: 'u', userCount: 1, checkedAt: 5 });
      db.setCustomTitle('c', 'Mine');
      const revision = db.titleRevision('c');
      db.deleteSession('c');
      expect(db.titleFailure('c')).toBeUndefined();
      expect(db.titleCheck('c')).toBeUndefined();
      // The revision stays with `meta`, which a reappearing transcript finds again.
      expect(db.titleRevision('c')).toBe(revision);
      expect(db.metaOf('c').customTitle).toBe('Mine');
    } finally {
      db.close();
    }
  });

  it('are created at open even when user_version already counts their steps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-title-tables-'));
    const path = join(dir, 'threadgarden.db');
    try {
      const raw = new DatabaseSync(':memory:');
      migrate(raw);
      // As if another branch's steps had taken these numbers: past them, no tables.
      raw.exec(`
        DROP TABLE title_checks;
        DROP TABLE title_revisions;
        DROP TABLE title_failures;
        DROP TRIGGER title_revision_insert;
        DROP TRIGGER title_revision_update;
      `);
      raw.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
      raw.close();
      const db = openDb(path);
      try {
        expect(tables(db)).toEqual(
          expect.arrayContaining(['title_checks', 'title_revisions', 'title_failures']),
        );
        db.setCustomTitle('c', 'A');
        expect(db.titleRevision('c')).toBe(1);
        db.setTitleCheck('c', { userId: 'u', userCount: 1, checkedAt: 1 });
        db.setTitleFailure('c', { failures: 1, retryAt: 1 });
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('createAgentPair writes a pending pair led by lead', () => {
    const db = openDb(':memory:');
    db.createAgentPair('lead-1', 'codex-other');
    expect(db.agentPair('lead-1')).toEqual({
      peerId: 'codex-other',
      activeId: 'lead-1',
      firstId: 'lead-1',
    });
    expect(db.agentPair('codex-other')).toEqual({
      peerId: 'lead-1',
      activeId: 'lead-1',
      firstId: 'lead-1',
    });
    expect([db.agentPending('lead-1'), db.agentPending('codex-other')]).toEqual([true, true]);
    db.close();
  });

  it('a chat started without a message waits, with its choices, until its first message', () => {
    const db = openDb(':memory:');
    db.markWaiting('empty-1', { model: 'opus', effort: 'high' });
    expect([db.chatWaiting('empty-1'), db.notStarted('empty-1')]).toEqual([true, true]);
    expect(db.agentPair('empty-1')).toBeUndefined();
    expect(db.agentChoices('empty-1')).toEqual({ model: 'opus', effort: 'high' });
    db.saveAgentChoices('empty-1', { effort: 'low' });
    expect(db.agentChoices('empty-1')).toEqual({ effort: 'low' });
    db.chatStarted('empty-1');
    expect([db.chatWaiting('empty-1'), db.notStarted('empty-1')]).toEqual([false, false]);
    expect(db.agentChoices('empty-1')).toEqual({});
    db.markWaiting('empty-2', {});
    db.deleteSession('empty-2');
    expect(db.chatWaiting('empty-2')).toBe(false);
    db.close();
  });
});
