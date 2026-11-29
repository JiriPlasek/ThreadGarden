/**
 * Token totals in the chat lists: with statistics for every chat, rebuilding
 * the catalog's corpus (after every `sessions.changed`, i.e. every finished
 * turn, on the event loop) stays a read of the sessions alone, costing about
 * what it costs without any statistics, and a page with totals stays within
 * the tab-switch budget (§8: ≤ 50 ms).
 */
import { describe, expect, it } from 'vitest';
import { Catalog } from '../../src/history/catalog.js';
import { openDb, STATS_TABLES } from '../../src/history/db.js';
import type { SessionStats } from '../../src/history/stats.js';
import { bestOf, slack } from './perf-helpers.js';

const opts = { platform: 'linux' as const, gitCommonDir: () => null };
const SESSIONS = 10_000;
const DAYS = 6;
const BASE = 1_700_000_000_000;

const statsOf = (i: number): SessionStats => ({
  firstAt: null,
  lastAt: null,
  days: Array.from({ length: DAYS }, (_, d) => ({
    day: `2026-10-${String(d + 1).padStart(2, '0')}`,
    model: d % 2 === 0 ? 'model-a' : 'model-b',
    userMessages: 3,
    assistantMessages: 5,
    inputTokens: 1000 + i,
    outputTokens: 2000,
    cacheReadTokens: 50_000,
    cacheCreationTokens: 4000,
  })),
  hours: [],
  tools: [],
  agents: [],
});

describe('chat token totals perf', () => {
  it(`corpus rebuild and pages over ${SESSIONS} chats × ${DAYS} stats days within budget`, async () => {
    const db = openDb(':memory:');
    for (let i = 0; i < SESSIONS; i++) {
      const id = `session-${i}`;
      db.upsertSession(
        {
          sessionId: id,
          summary: `Chat ${i}`,
          cwd: `/work/proj-${i % 50}`,
          lastModified: BASE + i,
        },
        `/work/proj-${i % 50}`,
      );
      db.replaceStats(id, statsOf(i), 1);
    }
    const catalog = new Catalog({ db, live: { list: () => [] }, externals: () => [], ...opts });
    catalog.list({ kind: 'active' }, undefined, 50); // warm up
    const times: Record<string, number> = {
      // What every finished turn costs: the corpus rebuilt from every row.
      corpusRebuild: await bestOf(5, () => {
        catalog.invalidate();
        return catalog.corpus();
      }),
      page: await bestOf(5, () => catalog.list({ kind: 'active' }, undefined, 50)),
      projectPage: await bestOf(5, () =>
        catalog.list({ kind: 'project', projectId: '/work/proj-7' }, undefined, 50),
      ),
      // A long project list, scrolled to its end in one page.
      wholeProject: await bestOf(5, () =>
        catalog.list({ kind: 'project', projectId: '/work/proj-7' }, undefined, 500),
      ),
    };
    console.info(
      `chat token totals over ${SESSIONS} sessions × ${DAYS} days: ` +
        Object.entries(times)
          .map(([k, v]) => `${k} ${v.toFixed(1)} ms`)
          .join(', '),
    );
    const page = catalog.list({ kind: 'active' }, undefined, 50).items;
    expect(page[0]?.totalTokens).toBe(DAYS * (1000 + SESSIONS - 1 + 56_000));
    for (const [k, v] of Object.entries(times)) expect(v, k).toBeLessThanOrEqual(50 * slack);

    // The same chats without statistics: the rebuild must not grow with them.
    // (Summing each chat's stats days in the shared query made it ~3× slower.)
    for (const t of STATS_TABLES) db.raw.exec(`DELETE FROM ${t}`);
    const withoutStats = await bestOf(5, () => {
      catalog.invalidate();
      return catalog.corpus();
    });
    console.info(`corpus rebuild without statistics: ${withoutStats.toFixed(1)} ms`);
    expect(times.corpusRebuild).toBeLessThanOrEqual(withoutStats * 1.5 + 5);
    db.close();
  });
});
