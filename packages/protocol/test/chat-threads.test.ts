import { describe, expect, it } from 'vitest';
import {
  ChatSummarySchema,
  SettingsPatchSchema,
  ThreadPlanItemSchema,
  ThreadPlanSchema,
  ThreadProposalSchema,
  methods,
  settingsDefaults,
} from '../src/index.js';

const item = { title: 'Fix add', task: 'Fix it', agent: 'codex' };
const thread = {
  sessionId: 't1',
  coordinatorId: 'c1',
  title: 'Fix add',
  agent: 'codex',
  state: 'ready',
  branch: 'threads/fix-add',
  base: 'abc123',
  position: 0,
  changes: { files: 1, added: 2, removed: 0, uncommitted: true },
  worktree: 'present',
};

describe('a thread plan', () => {
  it('takes 1 to 8 threads and never plan mode', () => {
    const plan = (n: number, permissionMode = 'acceptEdits') =>
      ThreadPlanSchema.safeParse({ threads: Array(n).fill(item), permissionMode }).success;
    expect([plan(0), plan(1), plan(8), plan(9)]).toEqual([false, true, true, false]);
    expect(plan(1, 'plan')).toBe(false);
  });

  it('refuses a title with a line break', () => {
    expect(
      ThreadPlanItemSchema.safeParse({ title: 'a\nb', task: 'x', agent: 'claude' }).success,
    ).toBe(false);
  });

  it('bounds the title and the task', () => {
    const ok = (title: number, task: number) =>
      ThreadPlanItemSchema.safeParse({
        title: 'a'.repeat(title),
        task: 'a'.repeat(task),
        agent: 'claude',
      }).success;
    expect([ok(1, 1), ok(80, 8000)]).toEqual([true, true]);
    expect([ok(0, 1), ok(81, 1), ok(1, 0), ok(1, 8001)]).toEqual([false, false, false, false]);
  });

  it('can say why one agent cannot be picked', () => {
    const proposal = {
      threads: [item],
      permissionMode: 'default',
      uncommitted: true,
      copies: ['.env'],
      unavailable: { codex: 'Codex is not signed in' },
    };
    expect(ThreadProposalSchema.parse(proposal)).toEqual(proposal);
  });

  it('carries optional effort choices for each provider and keeps old plans valid', () => {
    const plan = { threads: [item], permissionMode: 'auto' };
    expect(ThreadPlanSchema.parse(plan)).toEqual(plan);
    const proposal = {
      ...plan,
      threads: [{ ...item, effort: 'minimal' }],
      copies: [],
      uncommitted: false,
      unavailable: {},
      effortLevels: { claude: ['high'], codex: ['minimal', 'xhigh'] },
    };
    expect(ThreadProposalSchema.parse(proposal)).toEqual(proposal);
    expect(ThreadPlanItemSchema.parse({ ...item, effort: 'minimal' }).effort).toBe('minimal');
    for (const effort of ['', ' ', 'a\nb', 'x'.repeat(65), 4])
      expect(ThreadPlanItemSchema.safeParse({ ...item, effort }).success).toBe(false);
  });

  it('requires an explicit boolean and the current revision to change automatic starts', () => {
    const schema = methods['chatThreads.setAutoStart'].params;
    const target = { sessionId: 'lead', revision: 'r1' };
    expect(schema.safeParse({ ...target, enabled: false }).success).toBe(true);
    expect(schema.safeParse({ sessionId: 'lead', enabled: true }).success).toBe(false);
    expect(schema.safeParse(target).success).toBe(false);
    expect(schema.safeParse({ ...target, enabled: 'true' }).success).toBe(false);
  });
});

describe('chat lists', () => {
  const summary = {
    sessionId: 's1',
    title: 'A chat',
    projectId: 'p',
    cwd: '/p',
    status: 'idle',
    preview: '',
    lastActivity: 0,
    pinned: false,
    live: false,
    external: null,
  };

  it('carry a coordinator’s threads and a thread’s coordinator, both optional', () => {
    const plain = ChatSummarySchema.parse(summary);
    expect([plain.threads, plain.threadOf]).toEqual([undefined, undefined]);
    const nested = ChatSummarySchema.parse({
      ...summary,
      threads: [thread],
      threadOf: { coordinatorId: 'c0', title: 'Lead' },
    });
    expect(nested.threads).toEqual([thread]);
    expect(nested.threadOf).toEqual({ coordinatorId: 'c0', title: 'Lead' });
  });

  it('are asked to nest only by a client that says so', () => {
    expect(methods['places.counts'].params.parse({})).toEqual({});
    expect(methods['places.counts'].params.parse({ nest: true })).toEqual({ nest: true });
    const params = { place: { kind: 'active' }, limit: 10 };
    expect(methods['sessions.list'].params.parse(params)).toEqual(params);
    expect(methods['sessions.list'].params.parse({ ...params, nest: true })).toEqual({
      ...params,
      nest: true,
    });
  });

  it('keeps task counts and stopped entry actions on nested rows', () => {
    const threads = [
      { ...thread, runningTasks: 2 },
      { ...thread, sessionId: 'stopped', state: 'stopped', hasChat: false, canArchive: true },
    ];
    expect(ChatSummarySchema.parse({ ...summary, threads }).threads).toEqual(threads);
    const params = { sessionId: 't1', turnsOnly: true };
    expect(methods['chat.timeline'].params.parse(params)).toEqual(params);
  });
});

describe('the thread settings', () => {
  it('defaults to off, three at once', () => {
    expect(settingsDefaults).toMatchObject({ chatThreads: false, chatThreadsAtOnce: 3 });
  });

  it('allows 1 to 6 at once', () => {
    const ok = (chatThreadsAtOnce: number) =>
      SettingsPatchSchema.safeParse({ chatThreadsAtOnce }).success;
    expect([ok(1), ok(6)]).toEqual([true, true]);
    expect([ok(0), ok(7), ok(1.5)]).toEqual([false, false, false]);
  });
});
