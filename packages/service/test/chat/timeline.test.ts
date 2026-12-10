import { describe, expect, it } from 'vitest';
import type { ChatItem, ChatTask } from '@threadgarden/protocol';
import { projectTimeline } from '../../src/chat/timeline.js';

const T = Date.parse('2026-11-20T09:00:00Z');
const user = (id: string, ts = T): ChatItem => ({ kind: 'user', id, ts, text: `Prompt ${id}` });
const agent = (
  id: string,
  extra: Partial<Extract<ChatItem, { kind: 'toolCall' }>> = {},
): ChatItem => ({
  kind: 'toolCall',
  id,
  toolUseId: id,
  name: 'Agent',
  parentToolUseId: null,
  input: { description: `Work ${id}` },
  status: 'ok',
  startedAt: T + 1000,
  endedAt: T + 5000,
  resultText: 'Done',
  ...extra,
});

describe('timeline projection', () => {
  it('keeps repeated Codex exchanges and the live task under one child-agent block', () => {
    const child = '22222222-2222-4222-8222-222222222222';
    const call = (id: string): ChatItem =>
      agent(id, {
        name: 'collabAgentToolCall',
        input: { receiverThreadIds: [child], prompt: 'Review code' },
      });
    const p = projectTimeline(
      [user('u'), call('spawn'), call('send')],
      [
        {
          taskId: `codex-agent-${child}`,
          kind: 'agent',
          description: 'Review code',
          status: 'running',
          startedAt: T + 2000,
        },
      ],
    );
    expect(p.blocks.filter((b) => b.kind === 'agent')).toHaveLength(1);
    expect(p.blocks[0]?.agentCount).toBe(1);
    expect(p.blocks[1]?.status).toBe('running');
  });
  it('reports processed turn tokens, including cached input, and omits unknown usage', () => {
    const p = projectTimeline(
      [
        user('u'),
        {
          kind: 'result',
          id: 'r',
          isError: false,
          usage: { input_tokens: 2000000, cache_read_input_tokens: 2500000, output_tokens: 200000 },
        },
        user('next'),
      ],
      [],
    );
    expect(p.blocks[0]?.tokens).toBe(4700000);
    expect(p.blocks[1]?.tokens).toBeUndefined();
  });

  it('uses the task token count for its agent without adding it to the main turn', () => {
    const p = projectTimeline(
      [user('u'), agent('one')],
      [
        {
          taskId: 'a1',
          toolUseId: 'one',
          kind: 'agent',
          description: 'Work',
          status: 'completed',
          startedAt: T,
          tokens: 4700000,
        },
      ],
    );
    expect(p.blocks[1]?.tokens).toBe(4700000);
    expect(p.blocks[0]?.tokens).toBeUndefined();
  });
  it('summarizes complete turns without putting full messages in the summary', () => {
    const items: ChatItem[] = [
      user('u'),
      { kind: 'assistantText', id: 'a', markdown: 'Done\nwell', streaming: false },
      { kind: 'result', id: 'r', isError: false, ts: T + 10000 },
    ];
    const p = projectTimeline(items, []);
    expect(p.blocks).toMatchObject([
      {
        id: 'turn:u',
        kind: 'turn',
        title: 'Prompt u',
        outcome: 'Done well',
        status: 'completed',
        startedAt: T,
        promptAt: T,
        endedAt: T + 10000,
        toolCount: 0,
        agentCount: 0,
      },
    ]);
    expect(p.items.get('turn:u')).toEqual(items);
  });

  it('keeps unknown times unknown, including zero-valued historical user dates', () => {
    const p = projectTimeline([user('u', 0), { kind: 'result', id: 'r', isError: false }], []);
    expect(p.blocks[0]?.startedAt).toBeUndefined();
    expect(p.blocks[0]?.endedAt).toBeUndefined();
    expect(p.blocks[0]?.status).toBe('completed');
  });

  it('uses a known result duration to recover a missing turn start', () => {
    const p = projectTimeline(
      [user('u', 0), { kind: 'result', id: 'r', isError: false, ts: T + 10000, durationMs: 10000 }],
      [],
    );
    expect(p.blocks[0]).toMatchObject({ startedAt: T, endedAt: T + 10000 });
  });

  it('separates parallel agents and keeps their messages out of the main turn', () => {
    const child: ChatItem = {
      kind: 'assistantText',
      id: 'child',
      markdown: 'Child report',
      streaming: false,
      parentToolUseId: 'one',
    };
    const p = projectTimeline([user('u'), agent('one'), agent('two'), child], []);
    expect(p.blocks.map((b) => b.kind)).toEqual(['turn', 'agent', 'agent']);
    expect(p.blocks[0]).toMatchObject({ toolCount: 2, agentCount: 2, outcome: '' });
    expect(p.items.get('agent:one')).toContain(child);
    expect(p.items.get('turn:u')).not.toContain(child);
  });

  it('does not mistake a background launch for completion, then uses its notification', () => {
    const call = agent('one', { input: { description: 'Build', run_in_background: true } });
    expect(projectTimeline([user('u'), call], []).blocks[1]).toMatchObject({ status: 'unknown' });
    expect(projectTimeline([user('u'), call], []).blocks[1]?.endedAt).toBeUndefined();
    const notice: ChatItem = {
      kind: 'system',
      id: 'n',
      level: 'info',
      text: 'Failed',
      ts: T + 60000,
      detail:
        '<task-notification><task-id>a1</task-id><tool-use-id>one</tool-use-id><status>failed</status><summary>Tests failed</summary></task-notification>',
    };
    const p = projectTimeline([user('u'), call, notice], []);
    expect(p.blocks[1]).toMatchObject({
      status: 'failed',
      endedAt: T + 60000,
      outcome: 'Tests failed',
    });
    expect(p.agents.get('agent:one')).toBe('a1');
  });

  it('reads a notification whose envelope has attributes, and never one only in the text', () => {
    const call = agent('one', { input: { description: 'Build', run_in_background: true } });
    const withAttributes: ChatItem = {
      kind: 'system',
      id: 'n',
      level: 'info',
      text: 'Done',
      ts: T + 60000,
      detail:
        '<task-notification origin="cli"><tool-use-id>one</tool-use-id><status>completed</status><summary>Built</summary></task-notification>',
    };
    expect(projectTimeline([user('u'), call, withAttributes], []).blocks[1]).toMatchObject({
      status: 'completed',
      outcome: 'Built',
    });
    // A shell command's output that is exactly an envelope: its text, no detail.
    const output: ChatItem = {
      kind: 'system',
      id: 'out',
      level: 'info',
      text: '<task-notification><tool-use-id>one</tool-use-id><status>failed</status></task-notification>',
    };
    const p = projectTimeline([user('u'), call, output], []);
    expect(p.blocks[1]).toMatchObject({ status: 'unknown' });
    expect(p.items.get('agent:one')).not.toContain(output);
  });

  it('merges live task state without duplicating the launch and keeps agents after turn end', () => {
    const task: ChatTask = {
      taskId: 'a1',
      toolUseId: 'one',
      kind: 'agent',
      description: 'Build',
      status: 'running',
      startedAt: T + 1000,
    };
    const p = projectTimeline(
      [user('u'), agent('one'), { kind: 'result', id: 'r', isError: false, ts: T + 2000 }],
      [task],
    );
    expect(p.blocks).toHaveLength(2);
    expect(p.blocks[1]?.status).toBe('running');
    // A stale tool result must not close a currently running background agent.
    expect(p.blocks[1]?.endedAt).toBeUndefined();
  });

  it("gives a workflow's agents their own blocks, read from their agent ids", () => {
    const base = { kind: 'agent', status: 'running', startedAt: T + 1000 } as const;
    const tasks: ChatTask[] = [
      // A workflow's kind stays `other` on the wire.
      {
        ...base,
        kind: 'other',
        taskId: 'w1',
        toolUseId: 'wf',
        taskType: 'local_workflow',
        description: 'Probe',
      },
      {
        ...base,
        taskId: 'w1-1',
        taskType: 'workflow_agent',
        agentId: 'ag1',
        parentTaskId: 'w1',
        description: 'Build: a1',
      },
      {
        ...base,
        taskId: 'w1-2',
        taskType: 'workflow_agent',
        parentTaskId: 'w1',
        description: 'Build: a2',
        status: 'pending',
      },
    ];
    const p = projectTimeline([user('u')], tasks);
    // A queued agent has not started: it gets no block, so it is not drawn as running.
    expect(p.blocks.map((b) => b.title)).toEqual(['Prompt u', 'Probe', 'Build: a1']);
    // Only a started agent has a transcript; the workflow has none of its own.
    expect([...p.agents.entries()]).toEqual([['task:w1-1', 'ag1']]);
  });

  it('matches a thousand tasks to their blocks in linear time', () => {
    const n = 1_000;
    const tasks: ChatTask[] = Array.from({ length: n }, (_, i) => ({
      kind: 'agent',
      taskId: `w1-${i}`,
      taskType: 'workflow_agent',
      agentId: `ag${i}`,
      parentTaskId: 'w1',
      description: `a${i}`,
      status: 'completed',
      startedAt: T + i,
      endedAt: T + i + 1,
    }));
    // Each task's id is read a few times; matching every task against every block reads it ~n times.
    let reads = 0;
    const counted = tasks.map(
      (t) =>
        new Proxy(t, {
          get: (target, key, receiver) => {
            if (key === 'taskId') reads++;
            return Reflect.get(target, key, receiver) as unknown;
          },
        }),
    );
    const p = projectTimeline([user('u')], counted);
    expect(p.blocks).toHaveLength(n + 1);
    expect(reads).toBeLessThan(10 * n);
  });

  it('keeps a prompt queued mid-turn in that turn instead of splitting it', () => {
    const p = projectTimeline(
      [
        user('u'),
        { kind: 'assistantText', id: 'a1', markdown: 'Working on it', streaming: false },
        user('queued', T + 30_000),
        agent('tool', { name: 'Bash', input: {} }),
        { kind: 'assistantText', id: 'a2', markdown: 'Both done', streaming: false },
        { kind: 'result', id: 'r', isError: false, ts: T + 60_000 },
        user('next', T + 120_000),
        { kind: 'result', id: 'r2', isError: false, ts: T + 180_000 },
      ],
      [],
    );
    expect(p.blocks.filter((b) => b.kind === 'turn')).toMatchObject([
      { id: 'turn:u', status: 'completed', endedAt: T + 60_000, outcome: 'Both done' },
      { id: 'turn:next', startedAt: T + 120_000 },
    ]);
    expect(p.items.get('turn:u')?.map((i) => i.id)).toContain('queued');
  });

  it('a prompt with no known time starts an untimed turn', () => {
    const p = projectTimeline(
      [
        { kind: 'user', id: 'u', text: 'Old' },
        { kind: 'result', id: 'r', isError: false },
      ],
      [],
    );
    expect(p.blocks[0]).toMatchObject({ title: 'Old', status: 'completed' });
    expect(p.blocks[0]?.startedAt).toBeUndefined();
  });

  it('only marks an unfinished last turn as live when the service says it is working', () => {
    expect(projectTimeline([user('u')], [], true).blocks[0]?.status).toBe('running');
    expect(projectTimeline([user('u')], []).blocks[0]?.status).toBe('unknown');
  });
});
