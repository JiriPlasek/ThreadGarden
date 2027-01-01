/**
 * The sidebar at 10,000 chats in 100 projects: a page of a place (the first,
 * one deep in the list, a project's, a query's) and the project list stay
 * within budget while chats keep moving up. The order is kept in its own
 * indexed table, so a page reads only the rows it returns and the project list
 * walks one index entry per project, whatever the number of chats.
 */
import { describe, expect, it } from 'vitest';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import { Catalog, type LiveChat } from '../../src/history/catalog.js';
import { openDb } from '../../src/history/db.js';
import { bestOf, slack } from './perf-helpers.js';

const opts = { platform: 'linux' as const, gitCommonDir: () => null };
const CHATS = 10_000;
const PROJECTS = 100;
const BASE = 1_700_000_000_000;

/** A page of a place, at any depth (§8 tab switch is 50 ms; the list reads a few rows). */
const PAGE_MS = 5;
/** The project list, refreshed whenever a chat moves a project. */
const PROJECTS_MS = 5;
/** A page of 50 coordinators with five threads each: it answers with 300 chats, not 50. */
const NESTED_MS = 15;
/** A query's page (§8 full-text search is 150 ms; titles and text are matched first). */
const QUERY_MS = 50;

describe('sidebar order perf', () => {
  it(`pages and projects over ${CHATS} chats within budget`, async () => {
    const db = openDb(':memory:');
    db.raw.exec('BEGIN');
    for (let p = 0; p < PROJECTS; p++) {
      db.upsertProject({ projectId: `/work/p${p}`, path: `/work/p${p}`, displayName: `p${p}` });
    }
    for (let i = 0; i < CHATS; i++) {
      const project = `/work/p${i % PROJECTS}`;
      db.upsertSession(
        {
          sessionId: `session-${String(i).padStart(5, '0')}`,
          cwd: project,
          summary: i % 10 === 0 ? `refactor step ${i}` : `chat ${i}`,
          lastModified: BASE + i * 60_000,
        },
        project,
      );
    }
    // Some chats were written to since: their order differs from their last change.
    for (let i = 0; i < CHATS; i += 7) {
      db.raiseSortAt(`session-${String(i).padStart(5, '0')}`, BASE + (CHATS + i) * 60_000);
    }
    db.raw.exec('COMMIT');
    const live: LiveChat[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `session-${String(i * 450).padStart(5, '0')}`,
      cwd: `/work/p${(i * 450) % PROJECTS}`,
      status: i % 3 === 0 ? 'working' : 'idle',
      live: true,
      lastActivity: BASE + 2 * CHATS * 60_000,
    }));
    const store = new ThreadStore(db.raw);
    // Only what is read of the threads: no chats, no git.
    const coordinator = new Coordinator({ store } as never);
    const catalog = new Catalog({
      db,
      live: { list: () => live },
      externals: () => [],
      threads: { any: () => store.any(), known: (ids) => coordinator.known(ids) },
      ...opts,
    });

    const active = { kind: 'active' } as const;
    catalog.list(active, undefined, 50); // the corpus snapshot is built once
    let deep: string | undefined;
    for (let i = 0; i < 100; i++) deep = catalog.list(active, undefined, 50, deep).nextCursor;
    expect(deep).toBeDefined();
    let n = 0;
    const times: Record<string, number> = {
      first: await bestOf(5, () => catalog.list(active, undefined, 50)),
      deep: await bestOf(5, () => catalog.list(active, undefined, 50, deep)),
      project: await bestOf(5, () =>
        catalog.list({ kind: 'project', projectId: '/work/p7' }, undefined, 50),
      ),
      // A user message moves a chat (no corpus rebuild), then the list is asked again.
      afterMessage: await bestOf(5, () => {
        db.raiseSortAt(
          `session-0${String(1000 + n).padStart(4, '0')}`,
          BASE + 3 * CHATS * 60_000 + n++,
        );
        return catalog.list(active, undefined, 50);
      }),
      projects: await bestOf(5, () => catalog.projects()),
    };
    const query = await bestOf(5, () => catalog.list(active, 'refactor', 50));
    const nested = (query?: string, cursor?: string) =>
      catalog.list(active, query, 50, cursor, 'stable', true);
    times.nestedNoThreads = await bestOf(5, () => nested());
    // Of the 3,000 newest chats, five in six are threads of the sixth.
    const threadId = (i: number) => `session-${String(CHATS - 1 - i).padStart(5, '0')}`;
    store.add(
      Array.from({ length: 3000 }, (_, i) => i)
        .filter((i) => i % 6 !== 0)
        .map((i) => ({
          sessionId: threadId(i),
          coordinatorId: threadId(i - (i % 6)),
          position: i % 6,
          title: `thread ${i}`,
          task: 'Do it. '.repeat(100),
          agent: 'claude',
          effort: null,
          permissionMode: 'auto',
          state: 'done',
          branch: `threads/${i}`,
          base: 'abc',
          repo: '/work',
          dir: `/trees/${i}`,
          cwd: `/trees/${i}`,
          projectId: '/work/p0',
          worktree: 'present',
          archiveBranch: null,
          messagesLeft: 5,
          ownerStopped: false,
          error: null,
          nextMessage: null,
          turnBy: null,
        })),
    );
    expect(nested().items.filter((s) => s.threads).length).toBeGreaterThan(0);
    const nestedFirst = await bestOf(5, () => nested());
    const nestedDeep = await bestOf(5, () => nested(undefined, deep));
    const nestedQuery = await bestOf(5, () => nested('refactor'));
    console.info(
      `sidebar over ${CHATS} chats: ` +
        Object.entries({ ...times, query, nestedFirst, nestedDeep, nestedQuery })
          .map(([k, v]) => `${k} ${v.toFixed(2)} ms`)
          .join(', '),
    );
    for (const [k, v] of Object.entries(times)) {
      expect(v, k).toBeLessThanOrEqual((k === 'projects' ? PROJECTS_MS : PAGE_MS) * slack);
    }
    expect(query).toBeLessThanOrEqual(QUERY_MS * slack);
    expect(nestedFirst).toBeLessThanOrEqual(NESTED_MS * slack);
    expect(nestedDeep).toBeLessThanOrEqual(NESTED_MS * slack);
    expect(nestedQuery).toBeLessThanOrEqual(QUERY_MS * slack);
    // What the budgets rest on: pages walk the order index, not every chat.
    const plan = db.raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT o.session_id FROM sidebar_order o
         CROSS JOIN sessions s ON s.session_id = o.session_id
         LEFT JOIN chat_buckets b ON b.session_id = s.session_id
         LEFT JOIN meta m ON m.session_id = s.session_id
         LEFT JOIN chat_titles ct ON ct.session_id = s.session_id
         LEFT JOIN stats_sessions st ON st.session_id = s.session_id
         WHERE o.sort_at <= 1 ORDER BY o.sort_at DESC, o.session_id ASC LIMIT 51`,
      )
      .all()
      .map((r) => String(r.detail))
      .join('\n');
    expect(plan).toMatch(/USING (COVERING )?INDEX sidebar_order_at/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
    db.close();
  });
});
