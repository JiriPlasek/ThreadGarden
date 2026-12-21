import { describe, expect, it } from 'vitest';
import { foldChecklist, type ChatItem } from '../src/index.js';

let n = 0;
const call = (
  name: string,
  input: unknown,
  resultText?: string,
  status: 'running' | 'ok' | 'error' = 'ok',
): ChatItem => ({
  kind: 'toolCall',
  id: `i${++n}`,
  toolUseId: `t${n}`,
  name,
  input,
  status,
  ...(resultText === undefined ? {} : { resultText }),
  parentToolUseId: null,
});
const created = (id: string, subject: string, extra: Record<string, unknown> = {}): ChatItem =>
  call(
    'TaskCreate',
    { subject, description: `Do ${subject}`, ...extra },
    `Task #${id} created successfully: ${subject}`,
  );
const updated = (input: Record<string, unknown>): ChatItem => call('TaskUpdate', input, 'Updated');
const todo = (todos: { content: string; status: string }[]): ChatItem => ({
  kind: 'todo',
  id: `i${++n}`,
  todos,
});

describe('foldChecklist', () => {
  it('is null for a chat that never made a list', () => {
    expect(foldChecklist(null, [call('Bash', { command: 'ls' }, 'a')])).toBeNull();
  });

  it('builds tasks from TaskCreate answers and TaskUpdate calls', () => {
    const list = foldChecklist(null, [
      created('1', 'Write the spec', { activeForm: 'Writing the spec' }),
      created('2', 'Build it'),
      updated({ taskId: '1', status: 'completed' }),
      updated({ taskId: '2', status: 'in_progress', owner: 'main', addBlockedBy: ['1'] }),
    ]);
    expect(list).toEqual({
      showing: 'tasks',
      todos: [],
      tasks: [
        {
          id: '1',
          subject: 'Write the spec',
          description: 'Do Write the spec',
          activeForm: 'Writing the spec',
          status: 'completed',
          blockedBy: [],
        },
        {
          id: '2',
          subject: 'Build it',
          description: 'Do Build it',
          status: 'in_progress',
          owner: 'main',
          blockedBy: ['1'],
        },
      ],
    });
  });

  it('drops deleted tasks and records addBlocks on the blocked task', () => {
    const list = foldChecklist(null, [
      created('1', 'A'),
      created('2', 'B'),
      created('3', 'C'),
      updated({ taskId: '1', addBlocks: ['3'] }),
      updated({ taskId: '2', status: 'deleted' }),
    ]);
    expect(list?.tasks.map((t) => [t.id, t.blockedBy])).toEqual([
      ['1', []],
      ['3', ['1']],
    ]);
  });

  it('ignores calls that are still running or failed', () => {
    const list = foldChecklist(null, [
      created('1', 'A'),
      call('TaskCreate', { subject: 'B' }, undefined, 'running'),
      call('TaskUpdate', { taskId: '1', status: 'completed' }, 'Task not found', 'error'),
    ]);
    expect(list?.tasks.map((t) => [t.id, t.status])).toEqual([['1', 'pending']]);
  });

  it('shows a task updated before anything this chat read created it', () => {
    const list = foldChecklist(null, [updated({ taskId: 7, status: 'in_progress' })]);
    expect(list?.tasks).toEqual([
      { id: '7', subject: 'Task #7', status: 'in_progress', blockedBy: [] },
    ]);
  });

  it("takes TaskList's answer as the whole list", () => {
    const list = foldChecklist(null, [
      created('1', 'A'),
      created('2', 'B'),
      call('TaskList', {}, '#1 [completed] A\n#3 [pending] Made by a teammate'),
    ]);
    expect(list?.tasks.map((t) => [t.id, t.subject, t.status, t.description])).toEqual([
      ['1', 'A', 'completed', 'Do A'],
      ['3', 'Made by a teammate', 'pending', undefined],
    ]);
    expect(foldChecklist(list, [call('TaskList', {}, 'No tasks found')])?.tasks).toEqual([]);
    // An answer that isn't a list changes nothing.
    expect(foldChecklist(list, [call('TaskList', {}, 'Something else')])).toEqual(list);
  });

  it("parses the owner and blockers out of TaskList's lines", () => {
    const list = foldChecklist(null, [
      call(
        'TaskList',
        {},
        [
          '#1 [in_progress] Write the spec (researcher)',
          '#2 [pending] Build it (builder) [blocked by #1, #4]',
          '#3 [pending] Test it [blocked by #2]',
          '#4 [pending] Ship it',
        ].join('\n'),
      ),
    ]);
    expect(list?.tasks).toEqual([
      {
        id: '1',
        subject: 'Write the spec',
        status: 'in_progress',
        owner: 'researcher',
        blockedBy: [],
      },
      { id: '2', subject: 'Build it', status: 'pending', owner: 'builder', blockedBy: ['1', '4'] },
      { id: '3', subject: 'Test it', status: 'pending', blockedBy: ['2'] },
      { id: '4', subject: 'Ship it', status: 'pending', blockedBy: [] },
    ]);
  });

  it("leaves the main agent's TodoWrite list alone when a subagent writes its own", () => {
    const main = todo([{ content: 'Main step', status: 'in_progress' }]);
    const sub: ChatItem = {
      kind: 'todo',
      id: `i${++n}`,
      todos: [{ content: 'Subagent step', status: 'pending' }],
      parentToolUseId: 'agent-call',
    };
    const list = foldChecklist(null, [main, created('1', 'A'), sub]);
    expect(list?.todos.map((t) => t.subject)).toEqual(['Main step']);
    expect(list?.showing).toBe('tasks');
    expect(foldChecklist(null, [sub])).toBeNull();
  });

  it('keeps TodoWrite lists and shows the tool used last', () => {
    const list = foldChecklist(null, [
      created('1', 'A'),
      todo([
        { content: 'x', status: 'completed' },
        { content: 'y', status: 'in_progress' },
      ]),
    ]);
    expect(list?.showing).toBe('todos');
    expect(list?.todos).toEqual([
      { id: '1', subject: 'x', status: 'completed', blockedBy: [] },
      { id: '2', subject: 'y', status: 'in_progress', blockedBy: [] },
    ]);
    expect(list?.tasks).toHaveLength(1);
    expect(foldChecklist(list, [updated({ taskId: '1', status: 'completed' })])?.showing).toBe(
      'tasks',
    );
  });

  it('ends in the same list when the newest items are folded again on top of it', () => {
    const history = [
      created('1', 'A'),
      created('2', 'B'),
      updated({ taskId: '1', status: 'in_progress' }),
      call('TaskList', {}, '#1 [in_progress] A\n#2 [pending] B'),
      updated({ taskId: '1', status: 'completed', subject: 'A, done' }),
      created('3', 'C'),
      updated({ taskId: '2', status: 'deleted' }),
      updated({ taskId: '3', status: 'in_progress', addBlockedBy: ['1'] }),
    ];
    const whole = foldChecklist(null, history);
    for (let start = 0; start <= history.length; start++) {
      expect(foldChecklist(whole, history.slice(start))).toEqual(whole);
    }
  });
});
