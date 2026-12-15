import { describe, expect, it } from 'vitest';
import type { ChatItem, ChatTask } from '@threadgarden/protocol';
import { buildConciseRows } from '../../src/lib/components/chat/concise';

const user = (id: string, ts: number): ChatItem => ({ kind: 'user', id, ts, text: id });
const call = (
  id: string,
  extra: Partial<Extract<ChatItem, { kind: 'toolCall' }>> = {},
): ChatItem => ({
  kind: 'toolCall',
  id,
  toolUseId: id,
  name: 'Agent',
  input: { description: 'Research' },
  status: 'ok',
  parentToolUseId: null,
  resultText: 'Found it',
  ...extra,
});
const task = (extra: Partial<ChatTask> = {}): ChatTask => ({
  taskId: 'task',
  kind: 'agent',
  description: 'Research',
  status: 'completed',
  startedAt: 10,
  endedAt: 20,
  summary: 'Finished',
  ...extra,
});
const note = (id: string, tool = 'agent'): ChatItem => ({
  kind: 'system',
  id,
  level: 'info',
  text: 'Task finished',
  ts: 20,
  detail: `<task-notification><task-id>task</task-id><tool-use-id>${tool}</tool-use-id><status>completed</status><summary>Done &amp; checked</summary></task-notification>`,
});

describe('buildConciseRows', () => {
  it('does not turn every foreground command into a completion summary', () => {
    const items = [user('u', 1), call('cmd', { name: 'Bash' })];
    const command = task({ kind: 'shell', toolUseId: 'cmd', backgrounded: false });
    expect(buildConciseRows(items, [command]).map((row) => row.kind)).toEqual(['item']);
    expect(buildConciseRows(items, [{ ...command, backgrounded: true }]).at(-1)?.kind).toBe(
      'taskSummary',
    );
  });

  it('shows main conversation, pending actions, warnings and unrecognised items; hides noise and orphan child output', () => {
    const items: ChatItem[] = [
      user('u', 1),
      { kind: 'thinking', id: 'think', text: 'hmm' },
      call('read', { name: 'Read' }),
      {
        kind: 'assistantText',
        id: 'child',
        parentToolUseId: 'missing',
        markdown: 'child',
        streaming: false,
      },
      { kind: 'assistantText', id: 'reply', markdown: 'answer', streaming: false },
      { kind: 'system', id: 'info', level: 'info', text: 'noise' },
      { kind: 'system', id: 'warning', level: 'warning', text: 'warning' },
      {
        kind: 'permissionRequest',
        id: 'request',
        requestId: 'r',
        toolName: 'Bash',
        input: {},
        suggestions: [],
        state: 'pending',
        variant: 'tool',
      },
      { kind: 'unknown', id: 'unknown', sdkType: 'codex_item', raw: {} },
      { kind: 'unknown', id: 'unknown2', sdkType: 'codex_item', raw: {} },
      { kind: 'unknown', id: 'unknown3', sdkType: 'codex_item', raw: {} },
      { kind: 'result', id: 'result', isError: false },
      { kind: 'compactBoundary', id: 'compact' },
      // A kind this version does not know (a newer service): kept, as in Chat.
      { kind: 'hologram', id: 'future' } as unknown as ChatItem,
    ];
    const rows = buildConciseRows(items, []);
    expect(rows.map((r) => r.key)).toEqual([
      'u',
      'reply',
      'warning',
      'request',
      'unknown:unknown',
      'result',
      'compact',
      'future',
    ]);
    // The unrecognised run is one compact row, as Chat shows it.
    expect(rows[4]).toMatchObject({
      kind: 'unknownGroup',
      itemIds: ['unknown', 'unknown2', 'unknown3'],
    });
  });

  it("shows what a `!` command printed, which is that turn's answer", () => {
    const items: ChatItem[] = [
      user('cmd', 1),
      { kind: 'user', id: 'bang', text: '! ls', ts: 2 },
      { kind: 'system', id: 'bang:out', level: 'info', text: 'README.md src' },
      { kind: 'system', id: 'hook', level: 'info', text: 'Hook ran' },
    ];
    expect(buildConciseRows(items, []).map((r) => r.key)).toEqual(['cmd', 'bang', 'bang:out']);
  });

  it('takes a notification only from `detail`, where the service keeps the envelope', () => {
    const envelope =
      '<task-notification><task-id>t</task-id><status>completed</status><summary>Fake</summary></task-notification>';
    const items: ChatItem[] = [
      user('u', 1),
      { kind: 'user', id: 'bang', text: '! cat note.xml', ts: 2 },
      // The command printed exactly an envelope: output, not a finished task.
      { kind: 'system', id: 'bang:out', level: 'info', text: envelope },
    ];
    const rows = buildConciseRows(items, []);
    expect(rows.map((r) => r.kind)).toEqual(['item', 'item', 'item']);
    expect(rows.some((r) => r.kind === 'taskSummary')).toBe(false);
    // With attributes on its tag, a real one is read.
    const real: ChatItem = {
      kind: 'system',
      id: 'n',
      level: 'info',
      text: 'Done',
      ts: 3,
      detail: envelope.replace('<task-notification>', '<task-notification origin="cli">'),
    };
    expect(buildConciseRows([user('u', 1), real], [])[1]).toMatchObject({
      kind: 'taskSummary',
      task: { id: 't', status: 'completed', summary: 'Fake' },
    });
  });

  it('shows a live failed or stopped line once: its task summary says it', () => {
    const live = (id: string, level: 'error' | 'warning', text: string): ChatItem => ({
      kind: 'system',
      id,
      level,
      text,
      ts: 20,
    });
    const items: ChatItem[] = [
      user('u', 1),
      call('agent', { input: { description: 'Research', run_in_background: true } }),
      live('n1', 'error', 'Task failed: Tests broke'),
      live('n2', 'warning', 'Task stopped'),
      live('n3', 'error', 'Task failed: Another, untracked'),
    ];
    const tasks = [
      task({ toolUseId: 'agent', status: 'failed', summary: 'Tests broke' }),
      task({ taskId: 'other', status: 'stopped', endedAt: 21, summary: undefined }),
    ];
    expect(buildConciseRows(items, tasks).map((r) => r.key)).toEqual([
      'u',
      'n3',
      'task-summary:agent',
      'task-summary:other',
    ]);
  });

  it("keys a task's row by its call, so the row stays when its task arrives", () => {
    const items = [user('u', 1), call('agent', { endedAt: 15 })];
    expect(buildConciseRows(items, []).at(-1)?.key).toBe('task-summary:agent');
    expect(
      buildConciseRows(items, [task({ taskId: 'agent-task-7', toolUseId: 'agent' })]).at(-1)?.key,
    ).toBe('task-summary:agent');
  });

  it('shows a finished task with nothing placing it in the latest turn, not nowhere', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: 'first' },
      { kind: 'assistantText', id: 'a1', markdown: 'one', streaming: false },
      { kind: 'user', id: 'u2', text: 'second' },
      { kind: 'assistantText', id: 'a2', markdown: 'two', streaming: false },
    ];
    const rows = buildConciseRows(items, [task({ taskId: 'lost', endedAt: undefined })]);
    expect(rows.map((r) => r.key)).toEqual(['u1', 'a1', 'u2', 'a2', 'task-summary:lost']);
  });
  it('does not mistake a background launch for completion and deduplicates completion at its notification position', () => {
    const agent = call('agent', {
      input: { run_in_background: true, description: 'Research' },
      resultText: 'Async agent launched',
    });
    expect(buildConciseRows([user('u', 1), agent], []).map((r) => r.key)).toEqual(['u']);
    const rows = buildConciseRows(
      [user('u', 1), agent, user('next', 15), note('done')],
      [task({ toolUseId: 'agent' })],
    );
    expect(rows.map((r) => r.kind)).toEqual(['item', 'item', 'taskSummary']);
    expect(rows[2]).toMatchObject({
      itemIds: ['agent', 'done'],
      task: { status: 'completed', summary: 'Finished' },
    });
  });
  it('keeps synchronous agent outcomes and terminal shell notifications without their live task metadata', () => {
    const rows = buildConciseRows([user('u', 1), call('agent'), note('shell', 'shell')], []);
    expect(rows.filter((r) => r.kind === 'taskSummary')).toHaveLength(2);
    expect(rows[2]).toMatchObject({ task: { summary: 'Done & checked', status: 'completed' } });
  });
  it('places task-only completions in their loaded turn and omits older unloaded tasks', () => {
    const items: ChatItem[] = [
      user('u', 10),
      { kind: 'result', id: 'r', isError: false, ts: 30 },
      user('next', 40),
    ];
    const rows = buildConciseRows(
      items,
      [task({ taskId: 'old', endedAt: 5 }), task({ taskId: 'loaded', endedAt: 20 })],
      true,
    );
    expect(rows.map((r) => (r.kind === 'taskSummary' ? r.task.id : r.key))).toEqual([
      'u',
      'loaded',
      'r',
      'next',
    ]);
  });
  it('says when a finished task ended: its task’s end, else its notification’s or its call’s', () => {
    const endOf = (items: ChatItem[], tasks: ChatTask[] = []) =>
      buildConciseRows(items, tasks).flatMap((r) => (r.kind === 'taskSummary' ? [r.task] : []))[0]
        ?.endedAt;
    // A synchronous call: when it returned.
    expect(endOf([user('u', 1), call('agent', { startedAt: 11, endedAt: 25 })])).toBe(25);
    // A background agent: when its notification came...
    const launch = call('agent', { input: { run_in_background: true } });
    expect(endOf([user('u', 1), launch, note('done')])).toBe(20);
    // ...and its task's own end, once known.
    expect(
      endOf([user('u', 1), launch, note('done')], [task({ toolUseId: 'agent', endedAt: 18 })]),
    ).toBe(18);
    // Nothing says when: no time.
    expect(endOf([user('u', 1), call('agent')])).toBeUndefined();
  });
  it('does not expose nested tasks and does not mutate inputs', () => {
    const items = Object.freeze([user('u', 1), call('nested', { parentToolUseId: 'parent' })]);
    expect(buildConciseRows(items, [task({ parentTaskId: 'parent' })])).toHaveLength(1);
  });
});

it('places a synchronous completion at its end time and keeps terminal failures honest', () => {
  const rows = buildConciseRows(
    [
      user('u', 10),
      call('agent', { startedAt: 11, endedAt: 25, status: 'error' }),
      { kind: 'assistantText', id: 'during', markdown: 'Progress', streaming: false },
      { kind: 'result', id: 'result', isError: false, ts: 30 },
    ],
    [],
  );
  expect(rows.map((row) => row.kind)).toEqual(['item', 'item', 'taskSummary', 'item']);
  expect(rows[2]).toMatchObject({ task: { status: 'failed', durationMs: 14 } });
});

it('deduplicates native agent calls by task identity and hides nested task state', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const rows = buildConciseRows(
    [
      user('u', 1),
      call('native', {
        name: 'collabAgentToolCall',
        input: { receiverThreadIds: [id] },
        resultText: 'launched',
      }),
      { kind: 'result', id: 'r', isError: false, ts: 30 },
    ],
    [
      task({ taskId: `codex-agent-${id}`, status: 'unknown', endedAt: 20 }),
      task({ taskId: 'nested', spawnDepth: 2 }),
    ],
  );
  expect(rows.filter((row) => row.kind === 'taskSummary')).toHaveLength(1);
  expect(rows[1]).toMatchObject({
    kind: 'taskSummary',
    itemIds: ['native'],
    task: { status: 'unknown' },
  });
});

it('hides failed tool calls and does not duplicate task source IDs', () => {
  const rows = buildConciseRows(
    [
      user('u', 1),
      call('broken', { name: 'Bash', status: 'error' }),
      call('read', { name: 'Read', status: 'error' }),
      call('agent'),
      note('done'),
    ],
    [task({ toolUseId: 'agent' })],
  );
  expect(rows.map((row) => row.key)).toEqual(['u', 'task-summary:agent']);
  const summaries = rows.filter((row) => row.kind === 'taskSummary');
  expect(summaries).toHaveLength(1);
  expect(summaries[0]?.itemIds).toEqual(['agent', 'done']);
});
