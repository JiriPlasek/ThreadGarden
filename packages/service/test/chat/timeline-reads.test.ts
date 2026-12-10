import { describe, expect, it, vi } from 'vitest';
import type { ChatItem, TimelineBlock } from '@threadgarden/protocol';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { createTimelineReads, TIMELINE_LEASE_MS } from '../../src/chat/timeline-reads.js';
import type { TimelineProjection } from '../../src/chat/timeline.js';

const T = Date.parse('2026-11-20T09:00:00Z');
const M = 60_000;

const child = (i: number, at = T + i * 1000, text = `Step ${i}`): SessionMessage =>
  ({
    type: 'assistant',
    uuid: `m${i}`,
    session_id: 's',
    timestamp: new Date(at).toISOString(),
    message: { id: `msg${i}`, role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  }) as unknown as SessionMessage;

const agentBlock = (over: Partial<TimelineBlock> = {}): TimelineBlock => ({
  id: 'agent:call',
  kind: 'agent',
  title: 'Review',
  outcome: '',
  status: 'completed',
  startedAt: T,
  endedAt: T + 10 * M,
  toolCount: 0,
  agentCount: 0,
  ...over,
});

const launch: ChatItem = {
  kind: 'toolCall',
  id: 'call',
  toolUseId: 'call',
  name: 'Agent',
  input: { description: 'Review' },
  status: 'ok',
  parentToolUseId: null,
};

const projection = (block: TimelineBlock = agentBlock()): TimelineProjection => ({
  blocks: [block],
  items: new Map([[block.id, [launch]]]),
  agents: new Map([[block.id, 'agent-one']]),
});

const setup = (
  read: (offset?: number, limit?: number) => Promise<SessionMessage[]> | SessionMessage[],
  over: { agentWaitMs?: number; itemChars?: (item: ChatItem) => number } = {},
) => {
  let clock = T + 20 * M;
  const getSubagentMessages = vi.fn(
    async (_id: string, _agent: string, o?: { offset?: number; limit?: number }) => {
      const all = await read(o?.offset, o?.limit);
      return o?.limit === undefined ? all : all.slice(o.offset ?? 0, (o.offset ?? 0) + o.limit);
    },
  );
  const onError = vi.fn();
  const reads = createTimelineReads({
    adapter: { getSubagentMessages },
    historyOf: () => ({}),
    now: () => clock,
    onError,
    itemChars: () => 100,
    ...over,
  });
  return {
    reads,
    getSubagentMessages,
    onError,
    advance: (ms: number) => (clock += ms),
    activity: async (p: TimelineProjection, revision = 'r1') => {
      reads.touch('s');
      return reads.withAgentActivity('s', p, revision);
    },
  };
};

describe('timeline agent activity', () => {
  it('reads a settled agent once, whatever else is rebuilt', async () => {
    const h = setup(() => [child(1), child(2, T + 5 * M)]);
    const first = await h.activity(projection());
    expect(first.pending).toBe(false);
    expect(first.blocks[0]?.activity).toMatchObject({ replies: 2 });
    // A rebuilt projection (the history cache evicted the chat, or its file grew).
    await h.activity(projection(), 'r2');
    h.advance(10 * M);
    await h.activity(projection(), 'r3');
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(1);
  });

  it('reads an agent that never settled again only when its parent chat changed, once a minute at most', async () => {
    const h = setup(() => [child(1)]);
    const open = () => projection(agentBlock({ status: 'unknown', endedAt: undefined }));
    await h.activity(open(), 'r1');
    h.advance(5 * M);
    await h.activity(open(), 'r1'); // nothing changed: no read
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(1);
    await h.activity(open(), 'r2');
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
    h.advance(10_000);
    await h.activity(open(), 'r3'); // changed again, within the minute
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
    // It settles: read at once.
    await h.activity(projection(), 'r3');
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(3);
  });

  it('two blocks of one agent (a resumed workflow replays it) are each read once', async () => {
    const h = setup(() => [child(1)]);
    const replay = agentBlock({ id: 'task:w2-1', startedAt: T + 15 * M, endedAt: T + 15 * M });
    const both = (): TimelineProjection => ({
      blocks: [agentBlock(), replay],
      items: new Map(),
      agents: new Map([
        ['agent:call', 'agent-one'],
        ['task:w2-1', 'agent-one'],
      ]),
    });
    await h.activity(both());
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
    for (const r of ['r2', 'r3', 'r4']) await h.activity(both(), r);
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
  });

  it('reads a running agent at most once a minute', async () => {
    const h = setup(() => [child(1)]);
    const running = () => projection(agentBlock({ status: 'running', endedAt: undefined }));
    await h.activity(running());
    h.advance(20_000);
    await h.activity(running(), 'r2');
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(1);
    h.advance(M);
    await h.activity(running(), 'r3');
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
  });

  it('keeps the timeline when a read fails and retries it a minute later, not on every refresh', async () => {
    let fail = true;
    const h = setup(() => {
      if (fail) throw new Error('Child thread deleted');
      return [child(1)];
    });
    const first = await h.activity(projection());
    expect(first.blocks).toHaveLength(1);
    expect(first.blocks[0]?.activity).toBeUndefined();
    expect(h.onError).toHaveBeenCalledTimes(1);
    fail = false;
    await h.activity(projection());
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(1);
    h.advance(M);
    expect((await h.activity(projection())).blocks[0]?.activity).toBeDefined();
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
  });

  it('answers pending when reads are slow, reads two at a time, and skips reads once the Timeline is left', async () => {
    const gates: (() => void)[] = [];
    let open = 0;
    let most = 0;
    const h = setup(
      async () => {
        open++;
        most = Math.max(most, open);
        await new Promise<void>((r) => gates.push(r));
        open--;
        return [child(1)];
      },
      { agentWaitMs: 5 },
    );
    const blocks = Array.from({ length: 5 }, (_, i) => agentBlock({ id: `agent:${i}` }));
    const p: TimelineProjection = {
      blocks,
      items: new Map(blocks.map((b) => [b.id, [launch]])),
      agents: new Map(blocks.map((b, i) => [b.id, `agent-${i}`])),
    };
    const first = await h.activity(p);
    expect(first.pending).toBe(true);
    expect(most).toBe(2);
    // The user leaves the Timeline: the reads waiting for their turn do not run.
    h.advance(TIMELINE_LEASE_MS + 1);
    while (gates.length) {
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
    // Back in the Timeline: the skipped ones are read now; the two done ones are not read again.
    const again = h.activity(p);
    await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
    while (gates.length) {
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await again;
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(5);
    expect(most).toBe(2);
    const done = await h.activity(p);
    expect(done.pending).toBe(false);
    expect(done.blocks.every((b) => b.activity)).toBe(true);
  });
});

describe('timeline agent details', () => {
  const transcript = Array.from({ length: 600 }, (_, i) => child(i));

  it('pages a transcript through the SDK, reading only what follows', async () => {
    const h = setup(() => transcript);
    h.reads.touch('s');
    const p = projection();
    const pages = [];
    for (let offset = 0, more = true; more;) {
      const r = await h.reads.detail('s', p, 'agent:call', offset);
      pages.push(r.items.map((i) => i.id));
      offset += r.items.length;
      more = r.hasMore;
    }
    // Every message once, then the settled agent's turn footer.
    expect(pages.flat()).toHaveLength(601);
    expect(new Set(pages.flat()).size).toBe(601);
    expect(h.getSubagentMessages.mock.calls.map((c) => c[2]?.offset)).toEqual([0, 250, 500]);
    expect(h.getSubagentMessages.mock.calls.every((c) => c[2]?.limit === 250)).toBe(true);
    // Asked again (a refresh of an unchanged block): served from memory.
    await h.reads.detail('s', p, 'agent:call', 0);
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(3);
  });

  it('a block that changed reads its new tail', async () => {
    let shown = transcript.slice(0, 120);
    const h = setup(() => shown);
    h.reads.touch('s');
    const running = projection(agentBlock({ status: 'running', endedAt: undefined }));
    expect((await h.reads.detail('s', running, 'agent:call', 0)).hasMore).toBe(true);
    expect((await h.reads.detail('s', running, 'agent:call', 100)).items).toHaveLength(20);
    shown = transcript.slice(0, 150);
    const later = projection(agentBlock({ status: 'running', endedAt: undefined, toolCount: 1 }));
    expect((await h.reads.detail('s', later, 'agent:call', 120)).items).toHaveLength(30);
    expect(h.getSubagentMessages.mock.calls.map((c) => c[2]?.offset)).toEqual([0, 120]);
  });

  it('returns an earlier item a later page updated, for the caller to upsert', async () => {
    const tool = (i: number): SessionMessage =>
      ({
        type: 'assistant',
        uuid: `m${i}`,
        session_id: 's',
        message: {
          id: `msg${i}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'slow', name: 'Bash', input: {} }],
        },
        parent_tool_use_id: null,
      }) as unknown as SessionMessage;
    const result = {
      type: 'user',
      uuid: 'res',
      session_id: 's',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'slow', content: 'ok' }],
      },
      parent_tool_use_id: null,
    } as unknown as SessionMessage;
    const messages = transcript.slice(0, 260).map((m, i) => (i === 150 ? tool(150) : m));
    messages.splice(255, 0, result);
    const h = setup(() => messages);
    h.reads.touch('s');
    const p = projection();
    await h.reads.detail('s', p, 'agent:call', 0);
    await h.reads.detail('s', p, 'agent:call', 100);
    const third = await h.reads.detail('s', p, 'agent:call', 200);
    expect(third.items[0]).toMatchObject({ kind: 'toolCall', toolUseId: 'slow', status: 'ok' });
  });

  it('falls back to what the chat shows of the agent when its transcript cannot be read', async () => {
    const h = setup(() => {
      throw new Error('Codex child thread was deleted');
    });
    h.reads.touch('s');
    const r = await h.reads.detail('s', projection(), 'agent:call', 0);
    expect(r).toEqual({ items: [launch], hasMore: false });
    expect(h.onError).toHaveBeenCalledTimes(1);
  });
});

describe('timeline reads when the Timeline closes or several are open', () => {
  const many = (prefix: string, n: number): TimelineProjection => {
    const blocks = Array.from({ length: n }, (_, i) => agentBlock({ id: `agent:${prefix}${i}` }));
    return {
      blocks,
      items: new Map(blocks.map((b) => [b.id, [launch]])),
      agents: new Map(blocks.map((b, i) => [b.id, `${prefix}-${i}`])),
    };
  };

  it('closing drops its waiting reads at once, and another chat is not starved meanwhile', async () => {
    const gates: (() => void)[] = [];
    const order: string[] = [];
    const h = setup(
      async () => {
        await new Promise<void>((r) => gates.push(r));
        return [child(1)];
      },
      { agentWaitMs: 5 },
    );
    h.getSubagentMessages.mockImplementation(async (id: string, agent: string) => {
      order.push(`${id}/${agent}`);
      await new Promise<void>((r) => gates.push(r));
      return [child(1)];
    });
    h.reads.touch('big');
    await h.reads.withAgentActivity('big', many('a', 50), 'r');
    h.reads.touch('small');
    await h.reads.withAgentActivity('small', many('b', 2), 'r');
    expect(order).toEqual(['big/a-0', 'big/a-1']);
    // One slot frees: the waiting small chat goes before the big one's 48 others.
    gates.shift()!();
    await vi.waitFor(() => expect(order).toContain('small/b-0'));
    h.reads.close('big');
    while (gates.length) {
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await vi.waitFor(() => expect(order).toContain('small/b-1'));
    expect(order.filter((o) => o.startsWith('big/'))).toHaveLength(2);
  });

  it('closing frees its paged details', async () => {
    const h = setup(() => Array.from({ length: 300 }, (_, i) => child(i)));
    h.reads.touch('s');
    await h.reads.detail('s', projection(), 'agent:call', 0);
    h.reads.close('s');
    await h.reads.detail('s', projection(), 'agent:call', 100);
    // Read again from the start: nothing was kept.
    expect(h.getSubagentMessages.mock.calls.map((c) => c[2]?.offset)).toEqual([0, 0]);
  });
});

describe('timeline details of an agent that is still going', () => {
  it('a running background agent finds new steps every 10 s though its block looks the same', async () => {
    let shown = [child(0), child(1)];
    const h = setup(() => shown);
    h.reads.touch('s');
    const running = projection(agentBlock({ status: 'running', endedAt: undefined }));
    expect((await h.reads.detail('s', running, 'agent:call', 0)).items).toHaveLength(2);
    shown = [...shown, child(2)];
    h.advance(3000);
    expect((await h.reads.detail('s', running, 'agent:call', 0)).items).toHaveLength(2);
    h.advance(10_000);
    expect((await h.reads.detail('s', running, 'agent:call', 0)).items).toHaveLength(3);
  });

  it('an agent with no known end gets its footer only after a long quiet, after its steps', async () => {
    let shown = [child(0), child(1)];
    const h = setup(() => shown);
    h.reads.touch('s');
    const open = projection(agentBlock({ status: 'unknown', endedAt: undefined }));
    const first = await h.reads.detail('s', open, 'agent:call', 0);
    expect(first.items.map((i) => i.kind)).not.toContain('result');
    shown = [...shown, child(2)];
    h.advance(10_000);
    const next = await h.reads.detail('s', open, 'agent:call', 0);
    expect(next.items.map((i) => i.id)).toEqual(['m0', 'm1', 'm2']);
    h.advance(10 * 60_000);
    const quiet = await h.reads.detail('s', open, 'agent:call', 0);
    expect(quiet.items.slice(0, 3).map((i) => i.id)).toEqual(['m0', 'm1', 'm2']);
    expect(quiet.items.at(-1)?.kind).toBe('result');
  });

  it('an unreadable running agent is tried again every 10 s, not on every request', async () => {
    const h = setup(() => {
      throw new Error('Transcript is gone');
    });
    h.reads.touch('s');
    const running = projection(agentBlock({ status: 'running', endedAt: undefined }));
    expect((await h.reads.detail('s', running, 'agent:call', 0)).items).toEqual([launch]);
    await h.reads.detail('s', running, 'agent:call', 0);
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(1);
    h.advance(10_000);
    await h.reads.detail('s', running, 'agent:call', 0);
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
  });

  it('pages an agent bigger than the memory budget without starting over', async () => {
    const h = setup(() => Array.from({ length: 600 }, (_, i) => child(i)), {
      itemChars: () => 100_000, // 600 items: about 60 MB by this measure
    });
    h.reads.touch('s');
    for (let offset = 0, more = true; more;) {
      const r = await h.reads.detail('s', projection(), 'agent:call', offset);
      offset += r.items.length;
      more = r.hasMore;
    }
    expect(h.getSubagentMessages.mock.calls.map((c) => c[2]?.offset)).toEqual([0, 250, 500]);
  });
});

describe('one chat in two clients', () => {
  it('a read cancelled by another client closing the chat answers pending, and is read on the next read', async () => {
    const gates: (() => void)[] = [];
    const h = setup(
      async () => {
        await new Promise<void>((r) => gates.push(r));
        return [child(1)];
      },
      { agentWaitMs: 1000 },
    );
    const blocks = Array.from({ length: 3 }, (_, i) => agentBlock({ id: `agent:${i}` }));
    const p: TimelineProjection = {
      blocks,
      items: new Map(blocks.map((b) => [b.id, [launch]])),
      agents: new Map(blocks.map((b, i) => [b.id, `agent-${i}`])),
    };
    h.reads.touch('s');
    const desktop = h.reads.withAgentActivity('s', p, 'r');
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    h.reads.close('s'); // the phone left its Timeline of the same chat
    while (gates.length) gates.shift()!();
    const answer = await desktop;
    expect(answer.pending).toBe(true);
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(2);
    // The desktop asks again: the cancelled agent is read now.
    h.reads.touch('s');
    const again = h.reads.withAgentActivity('s', p, 'r');
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates.shift()!();
    const done = await again;
    expect(h.getSubagentMessages).toHaveBeenCalledTimes(3);
    expect(done.pending).toBe(false);
    expect(done.blocks.every((b) => b.activity)).toBe(true);
  });
});
