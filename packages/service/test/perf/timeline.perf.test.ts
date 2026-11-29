/**
 * The Timeline of a long chat with many agents: built once when it is opened
 * (each agent's transcript read once), then refreshed and paged from memory
 * while nothing changed, without reading the history or any agent again.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatItem, TimelineBlock } from '@threadgarden/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startService, type ServiceHandle } from '../../src/main.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { Normalizer } from '../../src/chat/normalize.js';
import { projectTimeline } from '../../src/chat/timeline.js';
import { bestOf, slack } from './perf-helpers.js';

const TURNS = 3000;
const AGENT_EVERY = 10; // 300 agents
const AGENT_MESSAGES = 60;
const T = Date.parse('2026-11-01T08:00:00Z');
const SESSION = 'timeline-big';

let dir: string;
let svc: ServiceHandle;
const adapter = new FakeAdapter();

const at = (ms: number) => new Date(ms).toISOString();
const message = (uuid: string, type: 'user' | 'assistant', content: unknown, ms: number) =>
  ({
    type,
    uuid,
    session_id: SESSION,
    timestamp: at(ms),
    message:
      type === 'user'
        ? { role: 'user', content }
        : { id: `api-${uuid}`, role: 'assistant', content },
    parent_tool_use_id: null,
  }) as unknown as SessionMessage;

const history = (): SessionMessage[] => {
  const out: SessionMessage[] = [];
  for (let i = 0; i < TURNS; i++) {
    const start = T + i * 5 * 60_000;
    out.push(message(`u${i}`, 'user', `Question ${i}`, start));
    if (i % AGENT_EVERY === 0) {
      out.push(
        message(
          `call${i}`,
          'assistant',
          [
            {
              type: 'tool_use',
              id: `agent${i}`,
              name: 'Agent',
              input: { description: `Agent ${i}` },
            },
          ],
          start + 1000,
        ),
        message(
          `res${i}`,
          'user',
          [
            {
              type: 'tool_result',
              tool_use_id: `agent${i}`,
              content: `Report ${i}\nagentId: child-${i} (for resuming to continue this agent)`,
            },
          ],
          start + 120_000,
        ),
      );
    }
    out.push(
      message(
        `a${i}`,
        'assistant',
        [{ type: 'text', text: `Answer ${i} `.repeat(20) }],
        start + 150_000,
      ),
    );
  }
  return out;
};

const subagent = (agentId: string): SessionMessage[] => {
  const i = Number(agentId.replace('child-', ''));
  const start = T + i * 5 * 60_000 + 2000;
  return Array.from({ length: AGENT_MESSAGES }, (_, k) =>
    k % 2 === 0
      ? message(
          `${agentId}-t${k}`,
          'assistant',
          [{ type: 'text', text: `Step ${k}` }],
          start + k * 1500,
        )
      : message(`${agentId}-p${k}`, 'user', `Follow-up ${k}`, start + k * 1500),
  );
};

const getSubagentMessages = vi.fn(
  async (_id: string, agentId: string, o?: { limit?: number; offset?: number }) => {
    const all = subagent(agentId);
    return o?.limit === undefined ? all : all.slice(o.offset ?? 0, (o.offset ?? 0) + o.limit);
  },
);

const call = async <T>(method: string, params: unknown): Promise<T> => {
  const r = await svc.router.dispatch(
    { id: 1, method, params },
    { clientId: 'perf', origin: 'local' },
  );
  if ('error' in r) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-perf-timeline-'));
  adapter.sessions.set(SESSION, {
    info: { sessionId: SESSION, summary: 'Big', lastModified: T, fileSize: 1000, cwd: dir },
    messages: history(),
  });
  Object.assign(adapter, { getSubagentMessages });
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    installSignalHandlers: false,
  });
  for (let i = 0; i < 600; i++) {
    if ((await call<{ all: number }>('places.counts', {})).all === 1) break;
    await new Promise((r) => setTimeout(r, 50));
  }
}, 60_000);

afterAll(async () => {
  await svc.close();
  await rm(dir, { recursive: true, force: true });
});

describe('timeline performance', () => {
  it('builds a 3,000-turn, 300-agent timeline once, then refreshes and pages it from memory', async () => {
    const reads = vi.spyOn(adapter, 'getSessionMessages');
    const t0 = performance.now();
    let first = await call<{ blocks: TimelineBlock[]; pending?: true }>('chat.timeline', {
      sessionId: SESSION,
    });
    while (first.pending)
      first = await call<{ blocks: TimelineBlock[]; pending?: true }>('chat.timeline', {
        sessionId: SESSION,
      });
    const build = performance.now() - t0;
    expect(first.blocks).toHaveLength(TURNS + TURNS / AGENT_EVERY);
    expect(first.blocks.filter((b) => b.kind === 'agent' && b.activity)).toHaveLength(
      TURNS / AGENT_EVERY,
    );
    expect(getSubagentMessages).toHaveBeenCalledTimes(TURNS / AGENT_EVERY);
    expect(reads).toHaveBeenCalledTimes(1);

    // The desktop refreshes on every change and every 5 s while something runs.
    const refresh = await bestOf(5, () => call('chat.timeline', { sessionId: SESSION }));

    const agent = first.blocks.find((b) => b.kind === 'agent')!;
    const turn = first.blocks.find((b) => b.kind === 'turn')!;
    const page = await bestOf(5, async () => {
      await call<{ items: ChatItem[] }>('chat.timelineDetail', {
        sessionId: SESSION,
        blockId: agent.id,
        offset: 0,
      });
      await call<{ items: ChatItem[] }>('chat.timelineDetail', {
        sessionId: SESSION,
        blockId: turn.id,
        offset: 0,
      });
    });
    console.info(
      `timeline: build ${build.toFixed(0)} ms, refresh ${refresh.toFixed(1)} ms, two detail pages ${page.toFixed(1)} ms`,
    );
    expect(build).toBeLessThanOrEqual(1000 * slack);
    expect(refresh).toBeLessThanOrEqual(25 * slack);
    expect(page).toBeLessThanOrEqual(25 * slack);
    // Nothing was read again: not the history, not an agent's activity (one paged detail read).
    expect(reads).toHaveBeenCalledTimes(1);
    expect(getSubagentMessages).toHaveBeenCalledTimes(TURNS / AGENT_EVERY + 1);
  }, 60_000);

  it('rebuilds the 3,000-turn timeline of a live chat (a change while it is shown) quickly', async () => {
    const n = new Normalizer({ turnEnds: true, observe: true });
    const byId = new Map<string, ChatItem>();
    for (const m of history()) for (const item of n.push(m).items) byId.set(item.id, item);
    const items = [...byId.values()];
    const rebuild = await bestOf(5, () =>
      projectTimeline(items, [], true, n.activityTimes(), T + TURNS * 5 * 60_000),
    );
    console.info(`timeline: rebuild ${rebuild.toFixed(1)} ms`);
    expect(rebuild).toBeLessThanOrEqual(100 * slack);
  });
});
