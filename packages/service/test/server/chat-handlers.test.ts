/** The chat.* / auth.* router methods against the real service wiring and a fake adapter. */
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CopyItemSchema,
  PROTOCOL_VERSION,
  type ChatItem,
  type TimelineBlock,
} from '@threadgarden/protocol';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/logger.js';
import { SINCE_CHARS } from '../../src/server/handlers/chat.js';
import { startService, type ServiceHandle, type StartOptions } from '../../src/main.js';
import type { PermissionUpdate, SessionMessage } from '../../src/sdk/adapter.js';
import type { ExternalSession } from '../../src/external/poller.js';
import { RESUME_VERIFIED_MS } from '../../src/chat/session-host.js';
import { markPartial } from '../../src/sdk/history-reads.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { Normalizer } from '../../src/chat/normalize.js';
import {
  init,
  lifecycle,
  notification,
  result,
  sdk,
  settle,
  started,
  streamEvent,
} from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';

let dir: string;
let svc: ServiceHandle | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-chat-'));
});
afterEach(async () => {
  await svc?.close();
  svc = undefined;
  await rm(dir, { recursive: true, force: true });
});

const msg = (
  sessionId: string,
  uuid: string,
  type: 'user' | 'assistant',
  text: string,
): SessionMessage =>
  ({
    type,
    uuid,
    session_id: sessionId,
    message:
      type === 'user'
        ? { role: 'user', content: text }
        : { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    parent_agent_id: null,
  }) as SessionMessage;

/** A history session the fake SDK knows about. */
const addHistory = (adapter: FakeAdapter, sessionId: string, turns: number, cwd = dir) => {
  const messages: SessionMessage[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push(msg(sessionId, `${sessionId}-u${i}`, 'user', `question ${i}`));
    messages.push(msg(sessionId, `${sessionId}-a${i}`, 'assistant', `answer ${i}`));
  }
  adapter.sessions.set(sessionId, {
    info: {
      sessionId,
      summary: `Chat ${sessionId}`,
      lastModified: 1_700_000_000_000,
      fileSize: 100,
      cwd,
    },
    messages,
  });
};

const start = async (adapter: FakeAdapter, over: Partial<StartOptions> = {}) => {
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    sessionEnv: { PATH: '/usr/bin' },
    installSignalHandlers: false,
    ...over,
  });
  const s = svc;
  // History is indexed in the background.
  await eventually(async () => {
    const r = await call('places.counts', {});
    return (r.result as { all: number } | undefined)?.all === adapter.sessions.size;
  });
  return s;
};

let nextId = 1;
const call = (method: string, params: unknown) =>
  svc!.router.dispatch(
    { id: nextId++, method, params },
    { clientId: 't', origin: 'local' },
  ) as Promise<{
    result?: unknown;
    error?: { code: string; message: string };
  }>;
const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await call(method, params);
  if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};
const code = async (method: string, params: unknown) => (await call(method, params)).error?.code;

it('formats a complete Yap transcript in isolation for a new or existing chat', async () => {
  const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
  const sessionId = 'codex-00000000-0000-4000-8000-000000000001';
  addHistory(adapter, sessionId, 1);
  adapter.oneShotReply = async () => '  Outline  ';
  await start(adapter);
  const transcript = 'Opening ' + 'some words '.repeat(7000) + 'last correction';
  const p = { cwd: dir, model: 'sonnet', transcript, format: 'notes' };
  expect(await ok('chat.yap', p)).toEqual({ text: 'Outline' });
  expect(adapter.oneShots[0]).toMatchObject({
    model: 'sonnet',
    systemPrompt: expect.stringContaining('notes'),
    prompt: JSON.stringify({ transcript }),
  });
  expect(adapter.oneShots[0]?.systemPrompt).toContain('one descriptive H1');
  expect(adapter.oneShots[0]?.systemPrompt).toContain('Yap mode');
  expect(await code('chat.yap', { ...p, sessionId })).toBe('INVALID_PARAMS');
  expect(await code('chat.yap', { ...p, transcript: ' ' })).toBe('INVALID_PARAMS');
  expect(await code('chat.yap', { ...p, sessionId: 'missing' })).toBe('INVALID_PARAMS');
  expect(
    await ok('chat.yap', { ...p, model: 'codex:chosen', sessionId, format: 'prompt' }),
  ).toEqual({ text: 'Outline' });
  expect(adapter.oneShots).toHaveLength(2);
  expect(adapter.oneShots[1]).toMatchObject({
    sourceSessionId: sessionId,
    model: 'codex:chosen',
    systemPrompt: expect.stringContaining('standalone prompt'),
  });
  expect(adapter.oneShots[1]!.sessionId).not.toBe(sessionId);
  expect(adapter.oneShots[1]!.fast).toBeUndefined();
});

it('keeps a headless host awake while formatting a paired laptop’s transcript', async () => {
  const adapter = new FakeAdapter();
  let finish!: (text: string) => void;
  const answer = new Promise<string>((resolve) => {
    finish = resolve;
  });
  adapter.oneShotReply = () => answer;
  const host = await start(adapter, {
    headless: true,
    platform: 'linux',
    host: null,
    remote: { addresses: ['127.0.0.1'], port: 0 },
  });
  const request = host.router.dispatch(
    {
      id: nextId++,
      method: 'chat.yap',
      params: { cwd: dir, model: 'sonnet', format: 'notes', transcript: 'A thought' },
    },
    { clientId: 'laptop', origin: 'remote', deviceId: 'paired' },
  );
  try {
    await eventually(() => adapter.oneShots.length === 1);
    expect(await ok('power.status', {})).toMatchObject({ busy: true, shutsDownAt: null });
  } finally {
    finish('# Notes');
  }
  expect(await request).toMatchObject({ result: { text: '# Notes' } });
  expect(await ok('power.status', {})).toMatchObject({ busy: false });
});

it('creates reviewed Yap Markdown for a new or existing chat, without overwriting or invoking a model', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'yap-source', 1);
  const service = await start(adapter, { clock: () => Date.UTC(2026, 11, 21, 14, 33, 22) });
  const filename = 'yap-2026-12-21T14-33-22.000Z.md';
  const content = '# Notes\n\n## Next steps\n\n- Review the café design  \n';
  const existing = { cwd: dir, sessionId: 'yap-source', content };
  expect(await ok('chat.yapSave', existing)).toEqual({ path: filename });
  expect(await code('chat.yapSave', { ...existing, content: 'changed' })).toBe('CHANGED_ON_DISK');
  expect(await readFile(join(dir, filename), 'utf8')).toBe(content);
  const cwd = join(dir, 'new');
  await mkdir(cwd);
  expect(await code('chat.yapSave', { ...existing, cwd })).toBe('INVALID_PARAMS');
  expect(await code('chat.yapSave', { ...existing, sessionId: 'missing' })).toBe('INVALID_PARAMS');
  expect(
    await service.router.dispatch(
      { id: nextId++, method: 'chat.yapSave', params: { cwd, content } },
      { clientId: 'phone', origin: 'remote', deviceId: 'paired' },
    ),
  ).toMatchObject({ result: { path: filename } });
  expect(await readFile(join(cwd, filename), 'utf8')).toBe(content);
  expect(adapter.oneShots).toHaveLength(0);
});

it('rejects invalid Yap saves and protects Claude configuration through links', async () => {
  await start(new FakeAdapter());
  const config = join(dir, 'claude', 'private');
  await mkdir(config, { recursive: true });
  const link = join(dir, 'linked');
  await symlink(config, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const cwd of [config, link])
    expect(await code('chat.yapSave', { cwd, content: 'private' })).toBe('PERMISSION');
  expect(await readdir(config)).toEqual([]);
  expect(await code('chat.yapSave', { cwd: 'relative', content: 'notes' })).toBe('INVALID_PARAMS');
  expect(await code('chat.yapSave', { cwd: dir, content: ' ' })).toBe('INVALID_PARAMS');
  expect(await code('chat.yapSave', { cwd: join(dir, 'missing'), content: 'notes' })).toBe(
    'NOT_FOUND',
  );
});

it('keeps provider errors private and refuses to bypass Claude routing for Yap', async () => {
  const adapter = new FakeAdapter();
  await start(adapter);
  const p = { cwd: dir, model: 'sonnet', transcript: 'private', format: 'prompt' };
  adapter.oneShotReply = async () => {
    throw new Error('private');
  };
  const failed = await call('chat.yap', p);
  expect(failed.error?.code).toBe('YAP_FAILED');
  expect(failed.error?.message).not.toContain('private');
  await mkdir(join(dir, '.claude'));
  const settings = join(dir, '.claude', 'settings.json');
  await writeFile(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example' } }));
  const refused = await call('chat.yap', p);
  expect(refused.error?.code).toBe('YAP_ROUTING');
  // Which file and setting, so the user can tell what to change; never the value.
  expect(refused.error?.message).toContain(`${settings} sets env.ANTHROPIC_BASE_URL`);
  expect(refused.error?.message).not.toContain('gw.example');
  expect(adapter.oneShots).toHaveLength(1);
});

it('formats Yap with Claude when the settings only set variables that route nothing', async () => {
  const adapter = new FakeAdapter();
  adapter.oneShotReply = async () => '# Notes';
  await start(adapter);
  await mkdir(join(dir, 'claude'), { recursive: true });
  await writeFile(
    join(dir, 'claude', 'settings.json'),
    JSON.stringify({ env: { pnpm_config_verify_deps_before_run: 'false' } }),
  );
  const p = { cwd: dir, model: 'sonnet', transcript: 'A thought', format: 'notes' };
  expect(await ok('chat.yap', p)).toEqual({ text: '# Notes' });
});

type Opened = { items: ChatItem[]; hasMore: boolean; seq: number; summary: { live: boolean } };

it('timeline covers history beyond the conversation tail and validates detail membership', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'timeline-history', 240);
  await start(adapter);
  const opened = await ok<Opened>('chat.open', { sessionId: 'timeline-history', tail: 2 });
  expect(opened.hasMore).toBe(true);
  const timeline = await ok<{ blocks: { id: string; title: string }[] }>('chat.timeline', {
    sessionId: 'timeline-history',
  });
  expect(timeline.blocks).toHaveLength(240);
  expect(timeline.blocks[0]?.title).toBe('question 0');
  const detail = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.timelineDetail', {
    sessionId: 'timeline-history',
    blockId: timeline.blocks[0]!.id,
  });
  expect(detail.items[0]).toMatchObject({ kind: 'user', text: 'question 0' });
  // Saved without a timestamp: no time, rather than a made-up one.
  expect(detail.items[0]).not.toHaveProperty('ts');
  expect(detail.hasMore).toBe(false);
  expect(
    await code('chat.timelineDetail', {
      sessionId: 'timeline-history',
      blockId: 'turn:some-other-chat',
    }),
  ).toBe('NOT_FOUND');
  expect(await code('chat.timeline', { sessionId: 'missing-chat' })).toBe('NOT_FOUND');
});

it('timeline detail pages a long turn without returning every message at once', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'long-turn', 1);
  adapter.sessions
    .get('long-turn')!
    .messages.push(
      ...Array.from({ length: 150 }, (_, i) =>
        msg('long-turn', `extra-${i}`, 'assistant', `Step ${i}`),
      ),
    );
  await start(adapter);
  const first = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.timelineDetail', {
    sessionId: 'long-turn',
    blockId: 'turn:long-turn-u0',
  });
  expect(first.items).toHaveLength(100);
  expect(first.hasMore).toBe(true);
  const next = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.timelineDetail', {
    sessionId: 'long-turn',
    blockId: 'turn:long-turn-u0',
    offset: 100,
  });
  expect(next.hasMore).toBe(false);
  expect(next.items.map((i) => i.id).some((id) => first.items.some((i) => i.id === id))).toBe(
    false,
  );
});

it('reads an unsettled background agent once while its history-only chat stays the same', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'unresolved-agent', 1);
  const T = Date.parse('2026-11-20T09:00:00Z');
  let clock = T + 10 * 60000;
  let latest = T + 60000;
  const row = adapter.sessions.get('unresolved-agent')!;
  row.messages = [
    {
      ...msg('unresolved-agent', 'launch', 'assistant', ''),
      timestamp: new Date(T).toISOString(),
      message: {
        content: [
          { type: 'tool_use', id: 'background', name: 'Agent', input: { run_in_background: true } },
        ],
      },
    } as SessionMessage,
    {
      ...msg('unresolved-agent', 'launched', 'user', ''),
      timestamp: new Date(T + 1000).toISOString(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'background',
            content: 'Launched\nagentId: child (for resuming this agent)',
          },
        ],
      },
    } as SessionMessage,
  ];
  const getSubagentMessages = vi.fn(async () => [
    {
      ...msg('unresolved-agent', 'child-answer', 'assistant', 'Progress'),
      timestamp: new Date(latest).toISOString(),
    },
  ]);
  Object.assign(adapter, { getSubagentMessages });
  await start(adapter, { clock: () => clock });
  const thread = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'unresolved-agent',
    turnsOnly: true,
  });
  expect(thread.blocks.map((b) => b.kind)).toEqual(['turn']);
  expect(getSubagentMessages).not.toHaveBeenCalled();
  const first = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'unresolved-agent',
  });
  await ok('chat.timeline', { sessionId: 'unresolved-agent' });
  expect(getSubagentMessages).toHaveBeenCalledTimes(1);
  // Nothing says it changed (the chat's file is the same, nothing runs): not read again.
  clock += 10 * 60000;
  latest += 60000;
  const next = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'unresolved-agent',
  });
  expect(getSubagentMessages).toHaveBeenCalledTimes(1);
  expect(next.blocks.find((b) => b.kind === 'agent')?.activity?.endedAt).toBe(
    first.blocks.find((b) => b.kind === 'agent')!.activity!.endedAt,
  );
});

it('agent inspection reads its own history through the SDK boundary, not the parent transcript', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'agents-history', 1);
  const row = adapter.sessions.get('agents-history')!;
  row.messages = [
    row.messages[0]!,
    {
      ...msg('agents-history', 'launch', 'assistant', ''),
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'call-agent',
            name: 'Agent',
            input: { description: 'Review code' },
          },
        ],
      },
    },
    {
      ...msg('agents-history', 'done', 'user', ''),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-agent',
            content: 'Review complete.\nagentId: agent-one (for resuming to continue this agent)',
          },
        ],
      },
    },
  ];
  const T = Date.parse('2026-11-20T09:00:00Z');
  row.messages = row.messages.map((m, i) => ({
    ...m,
    timestamp: new Date(T + (i === 2 ? 122 * 60000 : i * 1000)).toISOString(),
  }));
  const child = (id: string, type: 'user' | 'assistant', content: unknown, offset: number) => ({
    ...msg('agents-history', id, type, ''),
    timestamp: new Date(T + offset).toISOString(),
    message: { role: type, content },
  });
  const getSubagentMessages = vi
    .fn(async () => [
      child('child-prompt', 'user', 'Review this', 2000),
      child(
        'child-thinking',
        'assistant',
        [{ type: 'thinking', thinking: 'Check the code' }],
        3000,
      ),
      child(
        'child-tool',
        'assistant',
        [{ type: 'tool_use', id: 'bash', name: 'Bash', input: {} }],
        60000,
      ),
      child(
        'child-result',
        'user',
        [{ type: 'tool_result', tool_use_id: 'bash', content: 'Done' }],
        121 * 60000,
      ),
      child('child-followup', 'user', 'And check the tests', 121 * 60000 + 1000),
      child(
        'child-answer',
        'assistant',
        [{ type: 'text', text: 'Detailed child report' }],
        121 * 60000 + 2000,
      ),
    ])
    .mockRejectedValueOnce(new Error('Child history temporarily unavailable'));
  Object.assign(adapter, { getSubagentMessages });
  let clock = T + 200 * 60000;
  await start(adapter, { clock: () => clock });
  const incomplete = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'agents-history',
  });
  expect(incomplete.blocks).toHaveLength(2);
  expect(incomplete.blocks.find((b) => b.kind === 'agent')?.activity).toBeUndefined();
  // A failed read is tried again a minute later, not on every refresh.
  await ok('chat.timeline', { sessionId: 'agents-history' });
  expect(getSubagentMessages).toHaveBeenCalledTimes(1);
  clock += 60000;
  const complete = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'agents-history',
  });
  const activity = complete.blocks.find((b) => b.kind === 'agent')?.activity;
  expect(activity).toMatchObject({
    prompts: 2,
    replies: 1,
    reasoning: 1,
    toolCalls: 1,
    longestTool: { name: 'Bash', durationMs: 120 * 60000 },
  });
  await ok('chat.timeline', { sessionId: 'agents-history' });
  expect(getSubagentMessages).toHaveBeenCalledTimes(2); // one failed read, one cached successful read
  const detail = await ok<{ items: ChatItem[] }>('chat.timelineDetail', {
    sessionId: 'agents-history',
    blockId: 'agent:call-agent',
  });
  expect(getSubagentMessages).toHaveBeenLastCalledWith(
    'agents-history',
    'agent-one',
    expect.objectContaining({ offset: 0, limit: 250 }),
  );
  expect(detail.items).toContainEqual(
    expect.objectContaining({ kind: 'assistantText', markdown: 'Detailed child report' }),
  );
});
it('a history chat opened in the Chat view records no timing; a live chat records it as it streams', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'plain-history', 3);
  addHistory(adapter, 'plain-live', 1);
  const getSubagentMessages = vi.fn(async () => []);
  Object.assign(adapter, { getSubagentMessages });
  const observe = vi.spyOn(Normalizer.prototype as unknown as { observe: () => void }, 'observe');
  await start(adapter);
  await ok('chat.open', { sessionId: 'plain-history', tail: 10 });
  expect(observe).not.toHaveBeenCalled();
  // Live, timing is recorded as the reply streams, before any Timeline is opened...
  await ok('chat.send', { sessionId: 'plain-live', text: 'go on' });
  streamedReply(adapter, 'A streamed answer');
  await settle();
  await ok('chat.open', { sessionId: 'plain-live', tail: 10 });
  expect(observe).toHaveBeenCalled();
  expect(getSubagentMessages).not.toHaveBeenCalled();
  observe.mockRestore();
  // ...so the Timeline opened afterwards shows that turn's reply.
  const { blocks } = await ok<{ blocks: TimelineBlock[] }>('chat.timeline', {
    sessionId: 'plain-live',
  });
  expect(blocks.at(-1)?.activity?.replies).toBeGreaterThan(0);
});

it('chat.open sends a history prompt without a timestamp in a shape older desktops can copy', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'no-stamp', 1);
  await start(adapter);
  const opened = await ok<Opened>('chat.open', { sessionId: 'no-stamp', tail: 10 });
  const prompt = opened.items.find((i) => i.kind === 'user')!;
  // A desktop from before the Timeline copies items with `ts` required.
  const legacy = CopyItemSchema.options[0].extend({ ts: z.number() });
  expect(legacy.safeParse(prompt).success).toBe(true);
  expect(prompt).toMatchObject({ ts: 0 });
  // A newer desktop's copy takes it with or without.
  const withoutTs: Record<string, unknown> = { ...prompt };
  delete withoutTs.ts;
  expect(CopyItemSchema.safeParse(withoutTs).success).toBe(true);
});

it('chat.open sends the to-do list folded from the whole history, not only the tail', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'planned', 0);
  const row = adapter.sessions.get('planned')!;
  const toolUse = (uuid: string, id: string, name: string, input: unknown): SessionMessage =>
    ({
      ...msg('planned', uuid, 'assistant', ''),
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    }) as SessionMessage;
  const toolResult = (uuid: string, id: string, text: string): SessionMessage =>
    ({
      ...msg('planned', uuid, 'user', ''),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
    }) as SessionMessage;
  row.messages = [
    msg('planned', 'p0', 'user', 'plan it'),
    toolUse('c1', 'call-1', 'TaskCreate', { subject: 'SM1', description: 'First step' }),
    toolResult('r1', 'call-1', 'Task #1 created successfully: SM1'),
    toolUse('c2', 'call-2', 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
    toolResult('r2', 'call-2', 'Updated task #1 status'),
  ];
  for (let i = 0; i < 20; i++) {
    row.messages.push(msg('planned', `u${i}`, 'user', `question ${i}`));
    row.messages.push(msg('planned', `a${i}`, 'assistant', `answer ${i}`));
  }
  await start(adapter);
  const opened = await ok<Opened & { checklist: unknown }>('chat.open', {
    sessionId: 'planned',
    tail: 2,
  });
  expect(opened.items.some((i) => i.kind === 'toolCall')).toBe(false);
  expect(opened.checklist).toEqual({
    showing: 'tasks',
    todos: [],
    tasks: [
      {
        id: '1',
        subject: 'SM1',
        description: 'First step',
        status: 'in_progress',
        blockedBy: [],
      },
    ],
  });
});

it('chat.timelineClose from one client drops the queued reads, and another client still showing it reads them', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'two-clients', 1);
  const T = Date.parse('2026-11-20T09:00:00Z');
  const row = adapter.sessions.get('two-clients')!;
  row.messages = [{ ...row.messages[0]!, timestamp: new Date(T).toISOString() } as SessionMessage];
  for (let i = 0; i < 3; i++) {
    row.messages.push(
      {
        ...msg('two-clients', `launch-${i}`, 'assistant', ''),
        timestamp: new Date(T + 1000).toISOString(),
        message: {
          content: [
            { type: 'tool_use', id: `call-${i}`, name: 'Agent', input: { description: `A${i}` } },
          ],
        },
      } as SessionMessage,
      {
        ...msg('two-clients', `done-${i}`, 'user', ''),
        timestamp: new Date(T + 60000).toISOString(),
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: `call-${i}`,
              content: `Done.\nagentId: agent-${i} (for resuming to continue this agent)`,
            },
          ],
        },
      } as SessionMessage,
    );
  }
  const gates: (() => void)[] = [];
  const getSubagentMessages = vi.fn(async () => {
    await new Promise<void>((r) => gates.push(r));
    return [
      {
        ...msg('two-clients', 'child', 'assistant', 'Step'),
        timestamp: new Date(T + 2000).toISOString(),
      },
    ];
  });
  Object.assign(adapter, { getSubagentMessages });
  await start(adapter);
  const as = (clientId: string, method: string, params: unknown) =>
    svc!.router.dispatch(
      { id: nextId++, method, params },
      { clientId, origin: 'local' },
    ) as Promise<{
      result?: { blocks?: TimelineBlock[]; pending?: true };
    }>;
  const desktop = as('desktop', 'chat.timeline', { sessionId: 'two-clients' });
  await eventually(async () => gates.length === 2);
  expect((await as('phone', 'chat.timelineClose', { sessionId: 'two-clients' })).result).toEqual(
    {},
  );
  while (gates.length) gates.shift()!();
  // The desktop still shows it: told to ask again, and the dropped agent is read then.
  expect((await desktop).result?.pending).toBe(true);
  expect(getSubagentMessages).toHaveBeenCalledTimes(2);
  const again = as('desktop', 'chat.timeline', { sessionId: 'two-clients' });
  await eventually(async () => gates.length === 1);
  gates.shift()!();
  const done = (await again).result!;
  expect(done.pending).toBeUndefined();
  expect(getSubagentMessages).toHaveBeenCalledTimes(3);
  expect(done.blocks!.filter((b) => b.kind === 'agent').every((b) => b.activity)).toBe(true);
});

it('timeline pages reuse the built timeline and read nothing again while the chat is unchanged', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'paged-turn', 1);
  adapter.sessions
    .get('paged-turn')!
    .messages.push(
      ...Array.from({ length: 250 }, (_, i) =>
        msg('paged-turn', `more-${i}`, 'assistant', `Step ${i}`),
      ),
    );
  await start(adapter);
  await ok('chat.open', { sessionId: 'paged-turn', tail: 5 });
  const reads = vi.spyOn(adapter, 'getSessionMessages');
  await ok('chat.timeline', { sessionId: 'paged-turn' });
  // The Timeline's one read (with reply timing), then none for its pages or refreshes.
  expect(reads).toHaveBeenCalledTimes(1);
  const seen = new Set<string>();
  for (let offset = 0, more = true; more;) {
    const page = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.timelineDetail', {
      sessionId: 'paged-turn',
      blockId: 'turn:paged-turn-u0',
      offset,
    });
    for (const item of page.items) seen.add(item.id);
    offset += page.items.length;
    more = page.hasMore;
  }
  await ok('chat.timeline', { sessionId: 'paged-turn' });
  await ok('chat.open', { sessionId: 'paged-turn', tail: 5 });
  expect(seen.size).toBeGreaterThan(250);
  expect(reads).toHaveBeenCalledTimes(1);
});

it('agent details fall back to what the chat shows when the agent cannot be read', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'lost-agent', 1);
  const row = adapter.sessions.get('lost-agent')!;
  const T = Date.parse('2026-11-20T09:00:00Z');
  row.messages = [
    { ...row.messages[0]!, timestamp: new Date(T).toISOString() } as SessionMessage,
    {
      ...msg('lost-agent', 'launch', 'assistant', ''),
      timestamp: new Date(T + 1000).toISOString(),
      message: {
        content: [
          { type: 'tool_use', id: 'call-agent', name: 'Agent', input: { description: 'Gone' } },
        ],
      },
    } as SessionMessage,
    {
      ...msg('lost-agent', 'done', 'user', ''),
      timestamp: new Date(T + 60000).toISOString(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-agent',
            content: 'Done.\nagentId: agent-gone (for resuming to continue this agent)',
          },
        ],
      },
    } as SessionMessage,
  ];
  const getSubagentMessages = vi.fn(async () => {
    throw new Error('Transcript is gone');
  });
  Object.assign(adapter, { getSubagentMessages });
  await start(adapter);
  const detail = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.timelineDetail', {
    sessionId: 'lost-agent',
    blockId: 'agent:call-agent',
  });
  expect(detail.items).toEqual([
    expect.objectContaining({ kind: 'toolCall', toolUseId: 'call-agent' }),
  ]);
  expect(detail.hasMore).toBe(false);
});

const ids = (items: ChatItem[]) => items.map((i) => i.id);

it('regenerates an old chat name from its conversation without starting or resuming it', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'old-chat', 3);
  adapter.oneShotReply = async () => JSON.stringify({ title: 'Fix Safari callback handling' });
  await start(adapter);
  await ok('settings.set', { autoTitles: false });
  await ok('meta.update', { sessionId: 'old-chat', customTitle: 'Old name' });
  expect(
    await ok('chat.regenerateTitle', { sessionId: 'old-chat', apply: true, cwd: '/untrusted' }),
  ).toEqual({
    title: 'Fix Safari callback handling',
    changed: true,
  });
  expect(adapter.started).toHaveLength(0);
  expect(adapter.oneShots).toHaveLength(1);
  expect(adapter.oneShots[0]!.cwd).toBe(dir);
  expect(adapter.oneShots[0]!.prompt).toContain('question 2');
  expect(adapter.oneShots[0]!.prompt).toContain('answer 2');
  const opened = await ok<Opened>('chat.open', { sessionId: 'old-chat', tail: 100 });
  expect(opened.summary).toMatchObject({ title: 'Fix Safari callback handling', live: false });
});

it('answers TITLE_TOO_SOON to a request right after the last for the chat', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'old-chat', 3);
  adapter.oneShotReply = async () => JSON.stringify({ title: 'Suggested callback repair' });
  await start(adapter);
  await ok('chat.regenerateTitle', { sessionId: 'old-chat' });
  expect(await code('chat.regenerateTitle', { sessionId: 'old-chat' })).toBe('TITLE_TOO_SOON');
  expect(adapter.oneShots).toHaveLength(1);
});

it('suggests by default: a client must ask to save the name', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'old-chat', 3);
  adapter.oneShotReply = async () => JSON.stringify({ title: 'Suggested callback repair' });
  await start(adapter);
  await ok('meta.update', { sessionId: 'old-chat', customTitle: 'Saved name' });
  expect(await ok('chat.regenerateTitle', { sessionId: 'old-chat' })).toEqual({
    title: 'Suggested callback repair',
    changed: true,
  });
  const opened = await ok<Opened>('chat.open', { sessionId: 'old-chat', tail: 100 });
  expect(opened.summary).toMatchObject({ title: 'Saved name' });
});

it('suggests a name for a paused chat without saving or starting a conversation', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'old-chat', 3);
  adapter.oneShotReply = async () => JSON.stringify({ title: 'Suggested callback repair' });
  await start(adapter);
  await ok('meta.update', { sessionId: 'old-chat', customTitle: 'Saved name' });
  const before = await ok<Opened>('chat.open', { sessionId: 'old-chat', tail: 100 });
  expect(await ok('chat.regenerateTitle', { sessionId: 'old-chat', apply: false })).toEqual({
    title: 'Suggested callback repair',
    changed: true,
  });
  const after = await ok<Opened>('chat.open', { sessionId: 'old-chat', tail: 100 });
  expect(after.items).toEqual(before.items);
  expect(after.summary).toMatchObject({ title: 'Saved name', live: false });
  expect(adapter.started).toHaveLength(0);
  expect(adapter.oneShots).toHaveLength(1);
  expect(adapter.oneShots[0]!.sessionId).not.toBe('old-chat');
});

it('rejects unknown naming requests and keeps the old title when generation fails', async () => {
  const adapter = new FakeAdapter();
  addHistory(adapter, 'known', 1);
  await start(adapter);
  await ok('meta.update', { sessionId: 'known', customTitle: 'Keep this name' });
  expect(await code('chat.regenerateTitle', { sessionId: 'missing' })).toBe('NOT_FOUND');
  expect(adapter.oneShots).toHaveLength(0);
  adapter.oneShotReply = async () => {
    throw new Error('Private provider response');
  };
  const failed = await call('chat.regenerateTitle', { sessionId: 'known' });
  expect(failed.error?.code).toBe('TITLE_GENERATION_FAILED');
  expect(failed.error?.message).not.toContain('Private provider response');
  const opened = await ok<Opened>('chat.open', { sessionId: 'known', tail: 100 });
  expect(opened.summary).toMatchObject({ title: 'Keep this name', live: false });
  expect(adapter.started).toHaveLength(0);
});

it('chat.open and chat.since expose transient prompt predictions without adding history items', async () => {
  const adapter = new FakeAdapter();
  await start(adapter);
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'hello' });
  const fake = adapter.lastSession();
  fake.emit(result('r1'));
  await settle();
  const before = await ok<Opened>('chat.open', { sessionId, tail: 100 });
  fake.emit(
    sdk({ type: 'prompt_suggestion', uuid: 'p1', session_id: sessionId, suggestion: 'Run tests' }),
  );
  await settle();
  const opened = await ok<Opened & { promptSuggestion: unknown }>('chat.open', {
    sessionId,
    tail: 100,
  });
  expect(opened.promptSuggestion).toEqual({ id: 'p1', text: 'Run tests' });
  expect(ids(opened.items)).not.toContain('p1');
  const replay = await ok<{ events: unknown[] }>('chat.since', { sessionId, seq: before.seq });
  expect(replay.events).toContainEqual(
    expect.objectContaining({ promptSuggestion: opened.promptSuggestion }),
  );
  await ok('chat.send', { sessionId, text: 'my reply' });
  const next = await ok<{ promptSuggestion: unknown }>('chat.open', { sessionId, tail: 0 });
  expect(next.promptSuggestion).toBeNull();
});

/** Streams one assistant text block (stream-start uuid `sb`, final message `fin`) and a result. */
const streamedReply = (adapter: FakeAdapter, text: string) => {
  const fake = adapter.lastSession();
  fake.emit(streamEvent('st', { type: 'message_start', message: { id: 'api9' } }));
  fake.emit(
    streamEvent('sb', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
  );
  fake.emit(
    sdk({
      type: 'assistant',
      uuid: 'fin',
      session_id: 's',
      parent_tool_use_id: null,
      message: { id: 'api9', role: 'assistant', content: [{ type: 'text', text }] },
    }),
  );
  fake.emit(result('r2'));
};

const codexCommands = [
  { name: 'compact', description: 'Compact the conversation context', argumentHint: '' },
  {
    name: 'review',
    description: 'Review uncommitted changes or specify a target',
    argumentHint: '[instructions | --base <branch> | --commit <sha>]',
  },
];

describe('chat handlers', () => {
  it('reads only a live Codex catalog and keeps native diagnostics private', async () => {
    const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'Codex',
      model: 'codex:test-model',
    });
    const catalog = { items: [{ name: 'Repo', detail: 'read' }], truncated: false };
    const codexCatalog = vi.fn(async () => catalog);
    Object.assign(adapter.lastSession(), { codexCatalog });
    const read = { sessionId, kind: 'mcp' };
    expect(await code('codex.catalog', { ...read, sessionId: 'claude' })).toBe('INVALID_PARAMS');
    expect(
      await code('codex.catalog', {
        ...read,
        sessionId: 'codex-00000000-0000-4000-8000-000000000001',
      }),
    ).toBe('NOT_LIVE');
    expect(await ok('codex.catalog', read)).toEqual(catalog);
    expect(codexCatalog).toHaveBeenCalledExactlyOnceWith('mcp');
    codexCatalog.mockRejectedValueOnce(new Error('private command /token'));
    const { error } = await call('codex.catalog', read);
    expect(error?.code).toBe('CODEX_CATALOG_FAILED');
    expect(error?.message).not.toContain('private');
    expect(adapter.started).toHaveLength(1);
  });

  it('only controls the named live solo Codex chat, including from a paired device', async () => {
    const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
    const cold = 'codex-00000000-0000-4000-8000-000000000001';
    addHistory(adapter, cold, 1);
    await start(adapter);
    const goal = vi.fn(async () => ({ goal: null }));
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'Codex',
      model: 'codex:test-model',
    });
    const session = Object.assign(adapter.lastSession(), { codexGoal: goal });
    expect(await code('codex.goal', { sessionId: cold, action: 'resume' })).toBe('NOT_LIVE');
    expect(await code('codex.goal', { sessionId, action: 'resume' })).toBe('TURN_BUSY');
    expect(adapter.started).toHaveLength(1);
    expect(goal).not.toHaveBeenCalled();
    expect(await ok('codex.goal', { sessionId, action: 'pause' })).toEqual({ goal: null });
    session.emit(result('done'));
    await settle();
    const claude = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'Claude' });
    expect(await code('codex.goal', { ...claude, action: 'get' })).toBe('INVALID_PARAMS');
    const remote = await svc!.router.dispatch(
      { id: 1, method: 'codex.goal', params: { sessionId, action: 'set', objective: ' ship ' } },
      { clientId: 'phone', origin: 'remote', deviceId: 'paired-phone' },
    );
    expect(remote).toEqual({ id: 1, result: { goal: null } });
    expect(goal.mock.calls).toEqual([
      [{ action: 'pause' }],
      [{ action: 'set', objective: 'ship' }],
    ]);
    expect(session.sent).toHaveLength(1);
    expect(adapter.started).toHaveLength(2);
  });

  it('discovers Codex models cold and starts without Claude or an Anthropic key', async () => {
    const codexModels = [
      {
        value: 'codex:test-model',
        displayName: 'Codex Test',
        description: '',
        supportedEffortLevels: ['minimal', 'high'],
      },
    ];
    const adapter = Object.assign(new FakeAdapter(), {
      models: async () => codexModels,
      requireCodex: vi.fn(async () => {}),
      resumeCommand: async () => 'codex resume saved-thread',
    });
    await start(adapter, {
      apiKeyOnly: true,
      claude: { problem: 'missing', detail: 'Claude is not installed' },
    });
    expect(await ok('chat.models', { cwd: dir })).toEqual(codexModels);
    expect(await code('chat.create', { cwd: dir, text: 'Claude' })).toBe('API_KEY_REQUIRED');
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'Codex',
      model: 'codex:test-model',
      effort: 'minimal',
      permissionMode: 'bypassPermissions',
    });
    expect(sessionId).toMatch(/^codex-/);
    expect(adapter.requireCodex).toHaveBeenCalledOnce();
    expect(adapter.started.at(-1)?.options).toMatchObject({
      model: 'codex:test-model',
      effort: 'minimal',
      permissionMode: 'bypassPermissions',
    });
    adapter.lastSession().models = codexModels;
    expect(await ok('chat.models', { sessionId })).toEqual(codexModels);
    expect(await ok('chat.resumeCommand', { sessionId })).toEqual({
      command: 'codex resume saved-thread',
    });
    expect(await ok('system.status', {})).toMatchObject({
      claude: { found: false },
      codex: { found: true },
    });
  });

  it('preserves a client Codex id across retries and rejects runtime mismatches', async () => {
    const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
    await start(adapter);
    const sessionId = 'codex-00000000-0000-4000-8000-000000000001';
    const params = { cwd: dir, text: 'Codex', model: 'codex:test-model', sessionId };
    expect(await ok('chat.create', params)).toEqual({ sessionId });
    expect(await ok('chat.create', params)).toEqual({ sessionId });
    expect(adapter.started).toHaveLength(1);
    expect(
      await code('chat.create', { ...params, sessionId: '00000000-0000-4000-8000-000000000002' }),
    ).toBe('INVALID_PARAMS');
    expect(await code('chat.create', { ...params, model: 'sonnet' })).toBe('INVALID_PARAMS');
  });

  it('explains a missing Codex executable at create time', async () => {
    const adapter = Object.assign(new FakeAdapter(), {
      requireCodex: async () => {
        throw new Error('Install Codex CLI');
      },
    });
    await start(adapter);
    const response = await call('chat.create', { cwd: dir, text: 'hello', model: 'codex:default' });
    expect(response.error).toEqual({ code: 'CODEX_MISSING', message: 'Install Codex CLI' });
    expect(adapter.started).toHaveLength(0);
  });

  it('uses the saved new-chat default and allows an explicit ask-before-acting override', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    expect(await code('settings.set', { defaultPermissionMode: 'yolo' })).toBe('INVALID_PARAMS');
    await ok('settings.set', { defaultPermissionMode: 'bypassPermissions' });
    await ok('chat.create', { cwd: dir, text: 'use my default' });
    expect(adapter.lastSession().permissionMode).toBe('bypassPermissions');
    await ok('chat.create', { cwd: dir, text: 'ask this time', permissionMode: 'default' });
    expect(adapter.lastSession().permissionMode).toBe('default');
  });

  it.each(['chosen', 'picker', 'sdk-init', 'sdk-status'] as const)(
    'preserves a chat mode from %s across ending and a service restart, independently of the default',
    async (source) => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const mode = source === 'chosen' ? 'bypassPermissions' : 'auto';
      const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
        cwd: dir,
        text: 'start',
        permissionMode: source === 'chosen' ? mode : 'default',
      });
      addHistory(adapter, sessionId, 1);
      if (source === 'picker') await ok('chat.setPermissionMode', { sessionId, value: mode });
      if (source.startsWith('sdk-')) {
        adapter.lastSession().emit(
          sdk({
            type: 'system',
            subtype: source === 'sdk-init' ? 'init' : 'status',
            status: null,
            permissionMode: mode,
            uuid: 'mode-change',
            session_id: sessionId,
          }),
        );
        await settle();
      }
      await ok('settings.set', { defaultPermissionMode: 'plan' });
      await ok('chat.end', { sessionId });
      expect(await ok('chat.open', { sessionId, tail: 1 })).toMatchObject({
        header: { permissionMode: mode },
      });
      await ok('chat.send', { sessionId, text: 'continue after end' });
      expect(adapter.lastSession().permissionMode).toBe(mode);
      await svc!.close();
      svc = undefined;

      const again = new FakeAdapter();
      addHistory(again, sessionId, 1);
      await start(again);
      expect(await ok('settings.get', {})).toMatchObject({ defaultPermissionMode: 'plan' });
      expect(await ok('chat.open', { sessionId, tail: 1 })).toMatchObject({
        header: { permissionMode: mode },
      });
      await ok('chat.send', { sessionId, text: 'continue after reboot' });
      expect(again.lastSession().options).toMatchObject({
        resume: sessionId,
        permissionMode: mode,
      });
    },
  );

  it('continues history with no remembered mode in the new-chat default, then keeps that mode', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'old', 1);
    await start(adapter);
    await ok('settings.set', { defaultPermissionMode: 'bypassPermissions' });
    expect(await ok('chat.open', { sessionId: 'old', tail: 1 })).toMatchObject({
      header: { permissionMode: 'bypassPermissions' },
    });
    await ok('chat.send', { sessionId: 'old', text: 'continue' });
    expect(adapter.lastSession().options.permissionMode).toBe('bypassPermissions');

    // Continued once, the chat remembers its mode: a later default does not change it.
    await ok('chat.end', { sessionId: 'old' });
    await ok('settings.set', { defaultPermissionMode: 'plan' });
    await ok('chat.send', { sessionId: 'old', text: 'again' });
    expect(adapter.lastSession().options.permissionMode).toBe('bypassPermissions');
  });

  it('forks inherit the source chat permission mode', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'source', 1);
    await start(adapter);
    await ok('chat.send', { sessionId: 'source', text: 'start' });
    await ok('chat.setPermissionMode', { sessionId: 'source', value: 'auto' });
    const { sessionId } = await ok<{ sessionId: string }>('chat.fork', {
      sessionId: 'source',
      upToItemId: 'source-u0',
    });
    expect(await ok('chat.open', { sessionId, tail: 1 })).toMatchObject({
      header: { permissionMode: 'auto' },
    });
    await ok('chat.send', { sessionId, text: 'continue fork' });
    expect(adapter.lastSession().options.permissionMode).toBe('auto');
  });

  it('chat.open pages a history chat from the SDK and chat.older pages backwards', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 3);
    await start(adapter);

    const opened = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 3 });
    // Each history turn ends with its footer.
    expect(ids(opened.items)).toEqual(['h1-u2', 'h1-a2', 'turn-end:h1-a2']);
    expect(opened.hasMore).toBe(true);
    expect(opened.summary).toMatchObject({ sessionId: 'h1', status: 'history', live: false });
    expect(Number.isSafeInteger(opened.seq)).toBe(true);

    const older = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.older', {
      sessionId: 'h1',
      beforeItemId: 'h1-u2',
      limit: 3,
    });
    expect(ids(older.items)).toEqual(['h1-u1', 'h1-a1', 'turn-end:h1-a1']);
    expect(older.hasMore).toBe(true);
    const oldest = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.older', {
      sessionId: 'h1',
      beforeItemId: 'h1-a0',
      limit: 3,
    });
    expect(ids(oldest.items)).toEqual(['h1-u0']);
    expect(oldest.hasMore).toBe(false);

    expect(await code('chat.older', { sessionId: 'h1', beforeItemId: 'nope', limit: 3 })).toBe(
      'NOT_FOUND',
    );
    expect(await code('chat.open', { sessionId: 'missing', tail: 5 })).toBe('NOT_FOUND');
    // History-only: nothing new after the opened seq.
    expect(await ok('chat.since', { sessionId: 'h1', seq: opened.seq })).toEqual({
      events: [],
      seq: opened.seq,
    });
  });

  it('chat.open on a resumed chat shows its earlier conversation merged with live items', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    const before = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 50 });

    expect(await ok('chat.send', { sessionId: 'h1', text: 'follow up' })).toEqual({
      queued: false,
    });
    const fake = adapter.lastSession();
    expect(fake.options.resume).toBe('h1');
    const sent = fake.sent[0]!.uuid!;
    streamedReply(adapter, 'second answer');
    await settle();
    // Claude Code writes the same turn to the transcript; it must not show twice.
    const h = adapter.sessions.get('h1')!;
    h.messages.push(
      msg('h1', sent, 'user', 'follow up'),
      msg('h1', 'fin', 'assistant', 'second answer'),
    );

    const opened = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 50 });
    // The live turn's footer has the id history gives it: it shows once.
    expect(ids(opened.items)).toEqual([
      'h1-u0',
      'h1-a0',
      'turn-end:h1-a0',
      sent,
      'sb',
      'turn-end:fin',
    ]);
    expect(opened.summary.live).toBe(true);
    // The resumed session's events continue right after what the client had.
    const since = await ok<{ events: { seq: number }[] }>('chat.since', {
      sessionId: 'h1',
      seq: before.seq,
    });
    expect(since.events[0]?.seq).toBe(before.seq + 1);

    const tail = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 2 });
    expect(ids(tail.items)).toEqual(['sb', 'turn-end:fin']);
    expect(tail.hasMore).toBe(true);
    const older = await ok<{ items: ChatItem[]; hasMore: boolean }>('chat.older', {
      sessionId: 'h1',
      beforeItemId: 'sb',
      limit: 10,
    });
    expect(ids(older.items)).toEqual(['h1-u0', 'h1-a0', 'turn-end:h1-a0', sent]);
    expect(older.hasMore).toBe(false);
  });

  it('validates permission mode, effort and model at the router', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const base = { cwd: dir, text: 'x' };
    expect(await code('chat.create', { ...base, permissionMode: 'dontAsk' })).toBe(
      'INVALID_PARAMS',
    );
    expect(await code('chat.create', { ...base, effort: 'ultra' })).toBe('INVALID_PARAMS');
    expect(await code('chat.create', { ...base, model: ' ' })).toBe('INVALID_PARAMS');
    expect(adapter.started).toHaveLength(0);

    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      ...base,
      permissionMode: 'auto',
      effort: 'xhigh',
      model: 'opus',
    });
    const fake = adapter.lastSession();
    for (const value of ['dontAsk', 'yolo', '']) {
      expect(await code('chat.setPermissionMode', { sessionId, value })).toBe('INVALID_PARAMS');
    }
    for (const value of ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']) {
      await ok('chat.setPermissionMode', { sessionId, value });
      expect(fake.permissionMode).toBe(value);
    }
    expect(await code('chat.setEffort', { sessionId, value: 'ultra' })).toBe('INVALID_PARAMS');
    for (const value of ['low', 'medium', 'high', 'xhigh', 'max']) {
      await ok('chat.setEffort', { sessionId, value });
    }
    expect(await code('chat.setModel', { sessionId, value: '' })).toBe('INVALID_PARAMS');
    await ok('chat.setModel', { sessionId, value: 'claude-sonnet-5' });
    expect(fake.model).toBe('claude-sonnet-5');

    await ok('chat.end', { sessionId });
    expect(await code('chat.setModel', { sessionId, value: 'opus' })).toBe('NOT_LIVE');
  });

  it('chat.create starts a chat in bypassPermissions', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    await ok('chat.create', { cwd: dir, text: 'x', permissionMode: 'bypassPermissions' });
    expect(adapter.lastSession().permissionMode).toBe('bypassPermissions');
  });

  it('keeps pending requests accessible beyond the first page without moving its cursor', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
    const fake = adapter.lastSession();
    const first = fake.requestPermission('Bash', { command: 'ls' }, { requestId: 'first' });
    const second = fake.requestPermission('Bash', { command: 'pwd' }, { requestId: 'second' });
    await settle();
    const open = () => ok<Opened>('chat.open', { sessionId, tail: 1 });
    const page = await open();
    expect(page).toMatchObject({
      summary: { status: 'needsYou' },
      items: [{ requestId: 'second' }],
      pendingBeforeTail: [{ requestId: 'first', state: 'pending' }],
      hasMore: true,
    });
    expect(
      await ok('chat.older', { sessionId, beforeItemId: page.items[0]!.id, limit: 1 }),
    ).toMatchObject({ items: [{ requestId: 'first' }] });
    await ok('chat.respond', { sessionId, requestId: 'first', decision: 'allow' });
    await expect(first).resolves.toMatchObject({ behavior: 'allow' });
    expect(await open()).not.toHaveProperty('pendingBeforeTail');
    await ok('chat.respond', { sessionId, requestId: 'second', decision: 'deny' });
    await expect(second).resolves.toMatchObject({ behavior: 'deny' });
  });

  it('chat.respond never applies a bypassPermissions suggestion as an Always allow rule', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
    const bypass: PermissionUpdate = {
      type: 'setMode',
      mode: 'bypassPermissions',
      destination: 'session',
    };
    const decision = adapter
      .lastSession()
      .requestPermission('Bash', { command: 'ls' }, { requestId: 'q', suggestions: [bypass] });
    await settle();
    // The suggestion is not offered, so there is nothing to "always allow".
    expect(
      await code('chat.respond', {
        sessionId,
        requestId: 'q',
        decision: 'allowAlways',
        suggestionIndex: 0,
      }),
    ).toBe('INVALID_PARAMS');
    await ok('chat.respond', { sessionId, requestId: 'q', decision: 'allowAlways' });
    await expect(decision).resolves.toEqual({ behavior: 'allow' });
    expect(
      await code('chat.respond', { sessionId: 'nope', requestId: 'q', decision: 'deny' }),
    ).toBe('NOT_FOUND');
  });

  // The worker runs with the user's whole environment: a key set there for another
  // tool must not bill its chats; one set for Threadgarden does.
  const nativeWindows = (sessionEnv: NodeJS.ProcessEnv): Partial<StartOptions> => ({
    headless: true,
    platform: 'win32',
    host: null,
    remote: { addresses: ['127.0.0.1'], port: 0 },
    sessionEnv,
  });

  it(
    'a native Windows worker’s chats never get the user’s ANTHROPIC_API_KEY',
    { timeout: 20_000 },
    async () => {
      const adapter = new FakeAdapter();
      await start(
        adapter,
        nativeWindows({ Path: 'C:\\bin', ANTHROPIC_API_KEY: 'for-another-tool' }),
      );
      await ok('chat.create', { cwd: dir, text: 'one' });
      expect(adapter.lastSession().options.env).toEqual({ Path: 'C:\\bin' });
    },
  );

  it(
    'a native Windows worker’s chats get THREADGARDEN_ANTHROPIC_API_KEY',
    { timeout: 20_000 },
    async () => {
      const adapter = new FakeAdapter();
      await start(
        adapter,
        nativeWindows({ Path: 'C:\\bin', THREADGARDEN_ANTHROPIC_API_KEY: 'for-threadgarden' }),
      );
      await ok('chat.create', { cwd: dir, text: 'two' });
      expect(adapter.lastSession().options.env).toEqual({
        Path: 'C:\\bin',
        ANTHROPIC_API_KEY: 'for-threadgarden',
      });
    },
  );

  it('auth.setApiKey reaches new and resumed sessions only, and is never stored', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    await ok('chat.create', { cwd: dir, text: 'before' });
    const before = adapter.lastSession();
    expect(before.options.env).toEqual({ PATH: '/usr/bin' });

    await ok('auth.setApiKey', { key: 'sk-secret-123' });
    expect(before.options.env.ANTHROPIC_API_KEY).toBeUndefined();
    await ok('chat.create', { cwd: dir, text: 'after' });
    expect(adapter.lastSession().options.env).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-secret-123',
    });
    await ok('chat.send', { sessionId: 'h1', text: 'resume me' });
    expect(adapter.lastSession().options.env.ANTHROPIC_API_KEY).toBe('sk-secret-123');

    await ok('auth.setApiKey', { key: null });
    await ok('chat.create', { cwd: dir, text: 'reverted' });
    expect(adapter.lastSession().options.env).toEqual({ PATH: '/usr/bin' });

    await svc!.close();
    svc = undefined;
    const data = join(dir, 'data');
    for (const f of await readdir(data, { recursive: true })) {
      const body = await readFile(join(data, f)).catch(() => Buffer.alloc(0));
      expect(body.includes('sk-secret-123'), f).toBe(false);
    }
  });

  it('chat.send on a history chat is refused when resume is blocked; unverified is allowed', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'held', 1);
    addHistory(adapter, 'free', 1);
    let agents: () => Promise<string> = async () =>
      JSON.stringify([
        { pid: 7, cwd: dir, kind: 'interactive', startedAt: 1, sessionId: 'held', status: 'busy' },
      ]);
    await start(adapter, { externalRun: () => agents() });

    const blocked = await call('chat.send', { sessionId: 'held', text: 'hi' });
    expect(blocked.error?.code).toBe('RESUME_BLOCKED');
    expect(blocked.error?.message).toMatch(/\S/);
    expect(adapter.started).toHaveLength(0);

    await ok('chat.send', { sessionId: 'free', text: 'hi' });
    expect(adapter.lastSession().options.resume).toBe('free');

    agents = () => Promise.reject(new Error('agent view disabled'));
    expect((await ok<{ status: string }>('chat.resumeCheck', { sessionId: 'held' })).status).toBe(
      'unverified',
    );
    await ok('chat.send', { sessionId: 'held', text: 'confirmed by the user' });
    expect(adapter.lastSession().options.resume).toBe('held');
    // A live chat is never re-checked.
    agents = async () =>
      JSON.stringify([
        { pid: 7, cwd: dir, kind: 'interactive', startedAt: 1, sessionId: 'held', status: 'busy' },
      ]);
    expect(await ok('chat.send', { sessionId: 'held', text: 'again' })).toEqual({ queued: true });
  });

  it('chat.fork maps item ids to SDK message uuids and indexes the fork', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 2);
    await start(adapter);

    const fromHistory = await ok<{ sessionId: string }>('chat.fork', {
      sessionId: 'h1',
      upToItemId: 'h1-u1',
    });
    expect(adapter.forks.at(-1)).toMatchObject({ sessionId: 'h1', upToMessageId: 'h1-u1' });
    const forked = await ok<Opened>('chat.open', { sessionId: fromHistory.sessionId, tail: 50 });
    expect(ids(forked.items)).toEqual(['h1-u0', 'h1-a0', 'turn-end:h1-a0', 'h1-u1']);

    await ok('chat.fork', { sessionId: 'h1', upToItemId: 'h1-a0:1' });
    expect(adapter.forks.at(-1)?.upToMessageId).toBe('h1-a0');

    // A streamed assistant item is forked at its final SDK message.
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'q' });
    streamedReply(adapter, 'streamed');
    await settle();
    adapter.sessions.set(sessionId, {
      info: { sessionId, summary: 'live', lastModified: 1, fileSize: 1, cwd: dir },
      messages: [msg(sessionId, 'u', 'user', 'q'), msg(sessionId, 'fin', 'assistant', 'streamed')],
    });
    await ok('chat.fork', { sessionId, upToItemId: 'sb' });
    expect(adapter.forks.at(-1)).toMatchObject({ sessionId, upToMessageId: 'fin' });

    expect(await code('chat.fork', { sessionId: 'h1', upToItemId: 'not-a-message' })).toBe(
      'FORK_FAILED',
    );
  });

  it('without claude, history works and chat.create explains the problem', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter, {
      claude: { problem: 'missing', detail: 'Claude Code was not found on PATH.' },
      externalRun: undefined,
    });
    const created = await call('chat.create', { cwd: dir, text: 'x' });
    expect(created.error).toEqual({
      code: 'CLAUDE_MISSING',
      message: 'Claude Code was not found on PATH.',
    });
    expect(await code('chat.send', { sessionId: 'h1', text: 'x' })).toBe('CLAUDE_MISSING');
    expect(ids((await ok<Opened>('chat.open', { sessionId: 'h1', tail: 5 })).items)).toEqual([
      'h1-u0',
      'h1-a0',
      'turn-end:h1-a0',
    ]);
    expect(await ok('system.status', {})).toMatchObject({
      claude: { found: false, problem: 'Claude Code was not found on PATH.' },
    });
    expect(adapter.started).toHaveLength(0);
  });

  it('locates claude from the settings path and again when it changes', async () => {
    const adapter = new FakeAdapter();
    const locateClaude = vi.fn(async (p: string | null) =>
      p ? { path: p, version: '2.2.0' } : { problem: 'missing' as const, detail: 'not found' },
    );
    await start(adapter, { claude: undefined, locateClaude });
    expect(locateClaude).toHaveBeenCalledWith(null);
    expect(await code('chat.create', { cwd: dir, text: 'x' })).toBe('CLAUDE_MISSING');

    await ok('settings.set', { claudePath: '/opt/claude/claude' });
    await eventually(async () => {
      const s = await ok<{ claude: { found: boolean } }>('system.status', {});
      return s.claude.found;
    });
    await ok('chat.create', { cwd: dir, text: 'x' });
    expect(adapter.lastSession().options.claudePath).toBe('/opt/claude/claude');
  });

  it('offers native Codex commands before a paused chat has a running process', async () => {
    await start(new FakeAdapter());
    expect(
      await ok('chat.commands', { sessionId: 'codex-11111111-1111-4111-8111-111111111111' }),
    ).toEqual(codexCommands);
  });

  it('offers live Codex skills only for their own chat, without runtime paths', async () => {
    const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'Codex',
      model: 'codex:test-model',
    });
    const skill = { name: 'compact', skill: 'compact', description: 'My skill', argumentHint: '' };
    const fake = adapter.lastSession();
    const withPath = { ...skill, path: '/private/SKILL.md' };
    fake.commands = [...codexCommands, withPath];
    expect(await ok('chat.commands', { sessionId })).toEqual([...codexCommands, skill]);
    expect(await ok('chat.commands', { cwd: dir })).toEqual([]);
    vi.spyOn(fake, 'supportedCommands').mockRejectedValueOnce(new Error('Unavailable'));
    expect(await ok('chat.commands', { sessionId })).toEqual(codexCommands);
  });

  it('chat.commands and chat.models come from a live session and are remembered', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
    const fake = adapter.lastSession();
    fake.commands = [{ name: 'review', description: 'Review a PR', argumentHint: '<pr>' }];
    fake.models = [
      {
        value: 'opus',
        displayName: 'Opus',
        description: 'Most capable',
        supportedEffortLevels: ['low', 'high'],
      },
    ];
    const commands = [{ name: 'review', description: 'Review a PR', argumentHint: '<pr>' }];
    const models = [
      {
        value: 'opus',
        displayName: 'Opus',
        description: 'Most capable',
        supportedEffortLevels: ['low', 'high'],
      },
    ];
    expect(await ok('chat.commands', { sessionId })).toEqual(commands);
    expect(await ok('chat.models', { sessionId })).toEqual(models);

    await ok('chat.end', { sessionId });
    expect(await ok('chat.commands', { cwd: dir })).toEqual(commands);
    expect(await ok('chat.commands', {})).toEqual(commands);
    expect(await ok('chat.models', {})).toEqual(models);
  });

  describe('slash commands before a chat wakes', () => {
    const list = [
      { name: 'compact', description: 'Compact the chat', argumentHint: '' },
      { name: 'review', description: 'Review a PR', argumentHint: '<pr>' },
    ];
    const restart = async (adapter: FakeAdapter) => {
      await svc!.close();
      svc = undefined;
      svc = await startService({
        dataDir: join(dir, 'data'),
        claudeConfigDir: join(dir, 'claude'),
        adapter,
        claude: { path: '/bin/claude', version: '2.1.314' },
        externalRun: async () => '[]',
        sessionEnv: { PATH: '/usr/bin' },
        installSignalHandlers: false,
      });
    };
    const recordInDir = async () => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
      adapter.lastSession().commands = list;
      await ok('chat.commands', { sessionId });
    };

    it('a paused chat in a known project gets the list after a restart', async () => {
      await recordInDir();
      const adapter = new FakeAdapter();
      addHistory(adapter, 'h1', 1, dir);
      await restart(adapter);
      const got = await ok<{ name: string }[]>('chat.commands', { sessionId: 'h1' });
      expect(got).toEqual(list);
      expect(got.map((c) => c.name)).toContain('compact');
    }, 15_000);

    it('a project never seen falls back to the most recent list', async () => {
      await recordInDir();
      await restart(new FakeAdapter());
      expect(await ok('chat.commands', { cwd: join(dir, 'elsewhere') })).toEqual(list);
    }, 15_000);

    it("Codex chats get Codex's own commands, never a remembered Claude list", async () => {
      await recordInDir();
      await restart(new FakeAdapter());
      expect(
        await ok('chat.commands', { sessionId: 'codex-00000000-0000-4000-8000-000000000001' }),
      ).toEqual(codexCommands);
    }, 15_000);

    it('is empty when nothing was ever recorded', async () => {
      await start(new FakeAdapter());
      expect(await ok('chat.commands', { cwd: dir })).toEqual([]);
    });
  });

  describe('which slash commands are skills', () => {
    const reported = [
      { name: 'deploy', description: 'Deploy it (project)', argumentHint: '<env>' },
      { name: 'kit:review', description: '(kit) Review', argumentHint: '', aliases: ['review'] },
      { name: 'pdf', description: 'Read PDFs', argumentHint: '', aliases: ['office:pdf'] },
      { name: 'simplify', description: 'Simplify', argumentHint: '', builtin: true },
      { name: 'model', description: 'Set the model', argumentHint: '', builtin: true },
      { name: 'my-command', description: 'A custom command', argumentHint: '' },
    ];
    const skills = ['deploy', 'kit:review', 'office:pdf', 'simplify'];
    type Row = { name: string; skill?: string | null };
    const marks = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.name, r.skill]));
    const marked = {
      deploy: 'deploy',
      'kit:review': 'kit:review',
      pdf: 'office:pdf',
      simplify: 'simplify',
      model: null,
      'my-command': null,
    };
    const chatIn = async (adapter: FakeAdapter) => {
      const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
      const session = adapter.lastSession();
      session.commands = reported;
      return { sessionId, session };
    };
    const told = async (sessionId: string) =>
      eventually(async () =>
        (await ok<Row[]>('chat.commands', { sessionId })).some((r) => r.skill !== undefined),
      );

    it("marks the skills Claude Code's init lists, by name or alias, and nothing else", async () => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const { sessionId, session } = await chatIn(adapter);
      session.emit(init(sessionId, { skills }));
      await told(sessionId);
      expect(marks(await ok<Row[]>('chat.commands', { sessionId }))).toEqual(marked);
      // Remembered with the marks, for a chat without a process.
      await ok('chat.end', { sessionId });
      expect(marks(await ok<Row[]>('chat.commands', { cwd: dir }))).toEqual(marked);
    });

    it('says nothing about skills when Claude Code has not', async () => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const { sessionId, session } = await chatIn(adapter);
      session.emit(init(sessionId, { skills: undefined }));
      const rows = await ok<Row[]>('chat.commands', { sessionId });
      expect(rows).toHaveLength(reported.length);
      expect(rows.every((r) => !('skill' in r))).toBe(true);
    });

    it('a new chat gets the remembered skills until its own process lists them', async () => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const first = await chatIn(adapter);
      first.session.emit(init(first.sessionId, { skills }));
      await told(first.sessionId);
      await ok('chat.end', { sessionId: first.sessionId });
      const second = await chatIn(adapter);
      expect(marks(await ok<Row[]>('chat.commands', { sessionId: second.sessionId }))).toEqual(
        marked,
      );
      second.session.emit(init(second.sessionId, { skills: [] }));
      await eventually(async () =>
        (await ok<Row[]>('chat.commands', { sessionId: second.sessionId })).every(
          (r) => r.skill === null,
        ),
      );
    });

    it('a skill shadowed by a command of the same name is not offered', async () => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const { sessionId, session } = await chatIn(adapter);
      session.commands = [
        { name: 'clear', description: 'Start over', argumentHint: '', builtin: true },
        { name: 'clear', description: 'My skill', argumentHint: '' },
        // Its alias is another command's own name.
        { name: 'usage', description: '', argumentHint: '', builtin: true, aliases: ['cost'] },
        { name: 'cost', description: 'My skill', argumentHint: '' },
      ];
      session.emit(init(sessionId, { skills: ['clear', 'cost'] }));
      await told(sessionId);
      const rows = await ok<Row[]>('chat.commands', { sessionId });
      expect(rows.map((r) => r.skill)).toEqual([null, null, null, 'cost']);
    });

    it('a Codex chat in the folder does not answer for its Claude chats', async () => {
      const adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
      await start(adapter);
      const { sessionId, session } = await chatIn(adapter);
      session.emit(init(sessionId, { skills }));
      await told(sessionId);
      await ok('chat.end', { sessionId });
      await ok('chat.create', { cwd: dir, text: 'Codex', model: 'codex:test-model' });
      adapter.lastSession().commands = [{ name: 'compact', description: '', argumentHint: '' }];
      expect(marks(await ok<Row[]>('chat.commands', { cwd: dir }))).toEqual(marked);
      expect(marks(await ok<Row[]>('chat.commands', { sessionId }))).toEqual(marked);
    });
  });

  describe("Claude's models in the picker", () => {
    const claudeRows = [
      {
        value: 'default',
        displayName: 'Default (recommended)',
        description: 'Opus 5.5 · Most capable',
        resolvedModel: 'claude-opus-5-5',
      },
      {
        value: 'opus',
        displayName: 'Opus',
        description: 'Most capable',
        resolvedModel: 'claude-opus-5-5',
      },
      {
        value: 'sonnet',
        displayName: 'Sonnet',
        description: 'Fast',
        resolvedModel: 'claude-sonnet-5-5',
      },
    ];
    const expected = [{ ...claudeRows[1], isDefault: true }, claudeRows[2]];
    const live = async (models: typeof claudeRows) => {
      const adapter = new FakeAdapter();
      await start(adapter);
      const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'x' });
      adapter.lastSession().models = models;
      return { sessionId, adapter };
    };

    it('has no "default" row: the row it resolves to is marked as the default', async () => {
      const { sessionId } = await live(claudeRows);
      expect(await ok('chat.models', { sessionId })).toEqual(expected);
      expect(await ok('chat.models', {})).toEqual(expected);
    });

    it('names the default row after its model when no other row is that model', async () => {
      await live([{ ...claudeRows[0]!, resolvedModel: 'claude-fable-5-1' }, claudeRows[2]!]);
      expect(await ok('chat.models', {})).toEqual([
        {
          value: 'default',
          displayName: 'Fable 5.1',
          resolvedModel: 'claude-fable-5-1',
          description: 'Opus 5.5 · Most capable',
          isDefault: true,
        },
        claudeRows[2],
      ]);
    });

    it('are remembered across a restart, before any Claude chat runs', async () => {
      const { sessionId } = await live(claudeRows);
      await ok('chat.models', { sessionId });
      await svc!.close();
      svc = undefined;
      // A fresh adapter runs nothing: the list can only come from the database.
      svc = await startService({
        dataDir: join(dir, 'data'),
        claudeConfigDir: join(dir, 'claude'),
        adapter: new FakeAdapter(),
        claude: { path: '/bin/claude', version: '2.1.314' },
        externalRun: async () => '[]',
        sessionEnv: { PATH: '/usr/bin' },
        installSignalHandlers: false,
      });
      expect(await ok('chat.models', { sessionId })).toEqual(expected);
      expect(await ok('chat.models', {})).toEqual(expected);
    }, 15_000);
  });

  it('chat.open lists the tasks of a chat Threadgarden runs; chat.stopTask stops one', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    // A history-only chat has no tasks and nothing to stop.
    const history = await ok<Opened & { tasks: unknown[] }>('chat.open', {
      sessionId: 'h1',
      tail: 5,
    });
    expect(history.tasks).toEqual([]);
    expect(await code('chat.stopTask', { sessionId: 'h1', taskId: 'b1' })).toBe('NOT_LIVE');
    expect(await code('chat.stopTask', { sessionId: 'nope', taskId: 'b1' })).toBe('NOT_LIVE');

    await ok('chat.send', { sessionId: 'h1', text: 'start the dev server' });
    const fake = adapter.lastSession();
    fake.emit(
      started('b1', {
        task_type: 'local_bash',
        description: 'npm run dev',
        tool_use_id: 'toolu_1',
        is_backgrounded: true,
      }),
    );
    await settle();
    const opened = await ok<Opened & { tasks: { taskId: string; status: string }[] }>('chat.open', {
      sessionId: 'h1',
      tail: 5,
    });
    expect(opened.tasks).toEqual([
      expect.objectContaining({
        taskId: 'b1',
        kind: 'shell',
        description: 'npm run dev',
        status: 'running',
      }),
    ]);

    expect(await code('chat.stopTask', { sessionId: 'h1', taskId: 'ghost' })).toBe('UNKNOWN_TASK');
    fake.stopTaskError = new Error('not running');
    expect(await code('chat.stopTask', { sessionId: 'h1', taskId: 'b1' })).toBe('STOP_FAILED');
    fake.stopTaskError = undefined;
    expect(await ok('chat.stopTask', { sessionId: 'h1', taskId: 'b1' })).toEqual({});
    expect(fake.stoppedTasks).toEqual(['b1', 'b1']);

    fake.emit(notification('b1', 'stopped'));
    await settle();
    // The change replays through chat.since like items and status.
    const since = await ok<{ events: { seq: number; tasks?: { status: string }[] }[] }>(
      'chat.since',
      { sessionId: 'h1', seq: opened.seq },
    );
    const taskEvents = since.events.filter((e) => e.tasks !== undefined);
    expect(taskEvents.at(-1)?.tasks).toEqual([expect.objectContaining({ status: 'stopped' })]);
  });

  it('chat.open lists a message Claude has not read yet apart from the transcript', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'first',
    });
    const fake = adapter.lastSession();
    fake.emit(lifecycle(fake.sent[0]!.uuid!, 'started'));
    await settle();
    expect(await ok('chat.send', { sessionId, text: 'also this' })).toEqual({ queued: true });
    const queuedId = fake.sent[1]!.uuid!;

    type WithQueue = Opened & { queued: { id: string; text: string }[] };
    const before = await ok<WithQueue>('chat.open', { sessionId, tail: 50 });
    expect(before.queued).toEqual([{ id: queuedId, text: 'also this', ts: expect.any(Number) }]);
    expect(ids(before.items)).not.toContain(queuedId);

    fake.emit(lifecycle(queuedId, 'started'));
    await settle();
    const after = await ok<WithQueue>('chat.open', { sessionId, tail: 50 });
    expect(after.queued).toEqual([]);
    expect(after.items.at(-1)).toMatchObject({ id: queuedId, kind: 'user', text: 'also this' });
  });

  it('chat.withdraw takes a queued message back; one Claude never reads goes into the draft', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'first',
    });
    const fake = adapter.lastSession();
    fake.emit(lifecycle(fake.sent[0]!.uuid!, 'started'));
    await settle();
    await ok('chat.send', { sessionId, text: 'oops' });
    await ok('chat.send', { sessionId, text: 'second' });
    await ok('chat.send', { sessionId, text: 'third' });
    const [oops, second, third] = [fake.sent[1]!.uuid!, fake.sent[2]!.uuid!, fake.sent[3]!.uuid!];

    expect(await ok('chat.withdraw', { sessionId, messageId: oops })).toEqual({ text: 'oops' });
    expect(fake.withdrawn).toEqual([oops]);
    fake.withdrawAnswer = false;
    expect(await code('chat.withdraw', { sessionId, messageId: second })).toBe('NOT_QUEUED');
    expect(await code('chat.withdraw', { sessionId: 'nope', messageId: second })).toBe(
      'NOT_QUEUED',
    );

    // Stop cancels what is still queued: it goes in front of the saved draft.
    await ok('drafts.set', { key: sessionId, text: 'half-typed' });
    fake.interrupt = async () => {
      fake.emit(lifecycle(second, 'cancelled'));
      fake.emit(lifecycle(third, 'cancelled'));
      await settle();
    };
    await ok('chat.interrupt', { sessionId });
    expect(await ok('drafts.get', { key: sessionId })).toEqual({
      text: 'second\nthird\nhalf-typed',
    });
  });

  it('chat.since for a seq this service never issued is a GAP', async () => {
    await start(new FakeAdapter());
    expect(await code('chat.since', { sessionId: 'whatever', seq: 3 })).toBe('GAP');
  });

  it('chat.since for more than a fresh open would send is a GAP', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    await ok('chat.send', { sessionId: 'h1', text: 'go on' });
    streamedReply(adapter, 'short');
    await settle();
    const { seq } = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 50 });
    await ok('chat.send', { sessionId: 'h1', text: 'more' });
    streamedReply(adapter, 'x'.repeat(SINCE_CHARS / 2));
    await settle();
    expect(await ok('chat.since', { sessionId: 'h1', seq })).toMatchObject({
      events: expect.any(Array),
    });
    await ok('chat.send', { sessionId: 'h1', text: 'even more' });
    streamedReply(adapter, 'x'.repeat(SINCE_CHARS));
    await settle();
    expect(await code('chat.since', { sessionId: 'h1', seq })).toBe('GAP');
  });

  it('polls external sessions once claude is found after startup, without error noise before', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'held', 1);
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (m) => void errors.push(m),
      flush: async () => {},
    };
    const runs: string[] = [];
    const claudeRunner = (claudePath: string) => async () => {
      runs.push(claudePath);
      return JSON.stringify([
        { pid: 7, cwd: dir, kind: 'interactive', startedAt: 1, sessionId: 'held', status: 'busy' },
        { pid: 8, cwd: dir, kind: 'interactive', startedAt: 2, sessionId: 'ext-only' },
      ]);
    };
    const locateClaude = async (p: string | null) =>
      p ? { path: p, version: '2.2.0' } : { problem: 'missing' as const, detail: 'not found' };
    await start(adapter, {
      claude: undefined,
      externalRun: undefined,
      locateClaude,
      claudeRunner,
      logger,
    });

    // Not found yet: unverified, unavailable, and `claude agents` is never attempted.
    expect((await ok<{ status: string }>('chat.resumeCheck', { sessionId: 'held' })).status).toBe(
      'unverified',
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(await ok('system.status', {})).toMatchObject({ externalAvailable: false });
    expect(runs).toEqual([]);
    expect(errors).toEqual([]);

    await ok('settings.set', { claudePath: '/opt/claude/claude' });
    await eventually(async () => {
      const r = await ok<{ status: string }>('chat.resumeCheck', { sessionId: 'held' });
      return r.status === 'blocked';
    });
    expect(runs.every((p) => p === '/opt/claude/claude')).toBe(true);
    await eventually(
      async () => (await ok<{ externalAvailable: boolean }>('system.status', {})).externalAvailable,
    );
    const list = await ok<{ items: { sessionId: string; external: unknown }[] }>('sessions.list', {
      place: { kind: 'all' },
      limit: 50,
    });
    expect(list.items.find((i) => i.sessionId === 'ext-only')?.external).toMatchObject({
      kind: 'interactive',
    });
    expect(await code('chat.send', { sessionId: 'held', text: 'hi' })).toBe('RESUME_BLOCKED');
    expect(errors).toEqual([]);
  });

  it('reads a held chat’s history once for as long as Threadgarden holds it', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 5);
    await start(adapter);
    await ok('chat.send', { sessionId: 'h1', text: 'resume' });
    const reads = vi.spyOn(adapter, 'getSessionMessages');

    const first = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 3 });
    await ok('chat.open', { sessionId: 'h1', tail: 3 });
    let before = first.items[0]!.id;
    for (let i = 0; i < 3; i++) {
      const page = await ok<{ items: ChatItem[] }>('chat.older', {
        sessionId: 'h1',
        beforeItemId: before,
        limit: 2,
      });
      before = page.items[0]!.id;
    }
    expect(reads).toHaveBeenCalledTimes(1);

    // Items the live process adds after the read still show (from the snapshot).
    adapter.lastSession().emit(result('r-live'));
    await settle();
    const after = await ok<Opened>('chat.open', { sessionId: 'h1', tail: 1 });
    expect(ids(after.items)).toEqual(['r-live']);
    expect(reads).toHaveBeenCalledTimes(1);

    // Ending releases the chat: the transcript is read again (it now holds the live turns).
    await ok('chat.end', { sessionId: 'h1' });
    await ok('chat.open', { sessionId: 'h1', tail: 3 });
    expect(reads).toHaveBeenCalledTimes(2);
    // A resume is a new process: its view starts from a fresh read too.
    await ok('chat.send', { sessionId: 'h1', text: 'again' });
    await ok('chat.open', { sessionId: 'h1', tail: 3 });
    expect(reads).toHaveBeenCalledTimes(3);
    // So does a stop-all followed by an open.
    await ok('work.stopAll', {});
    await ok('chat.open', { sessionId: 'h1', tail: 3 });
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it('does not re-index a chat while its turn streams; indexes it once the turn ends', async () => {
    const adapter = new FakeAdapter();
    // A stand-in Claude config dir (temporary): the watcher reports transcript appends.
    const project = join(dir, 'claude', 'projects', 'p');
    await mkdir(project, { recursive: true });
    await start(adapter);
    const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd: dir, text: 'hi' });
    const reads = vi.spyOn(adapter, 'getSessionInfo');
    const indexedNow = () => reads.mock.calls.some((c) => c[0] === sessionId);
    // Claude Code appends to the transcript while the turn streams.
    await writeFile(join(project, `${sessionId}.jsonl`), '{}');
    await new Promise((r) => setTimeout(r, 400));
    await writeFile(join(project, `${sessionId}.jsonl`), '{}{}');
    await new Promise((r) => setTimeout(r, 900)); // past the watcher's 500 ms debounce
    expect(indexedNow()).toBe(false);
    adapter.lastSession().emit(result('r1')); // the turn ends: the chat is idle
    await eventually(indexedNow);
  });

  it('API-key-only build: chats start and resume only with an API key set', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter, { apiKeyOnly: true });
    const created = await call('chat.create', { cwd: dir, text: 'x' });
    expect(created.error?.code).toBe('API_KEY_REQUIRED');
    expect(created.error?.message).toMatch(/API key/);
    expect(await code('chat.send', { sessionId: 'h1', text: 'x' })).toBe('API_KEY_REQUIRED');
    expect(adapter.started).toHaveLength(0);
    // History still works without a key.
    expect(ids((await ok<Opened>('chat.open', { sessionId: 'h1', tail: 5 })).items)).toHaveLength(
      3,
    );

    await ok('auth.setApiKey', { key: 'sk-ant-test' });
    await ok('chat.create', { cwd: dir, text: 'x' });
    expect(adapter.lastSession().options.env?.ANTHROPIC_API_KEY).toBe('sk-ant-test');
    await ok('auth.setApiKey', { key: null });
    expect(await code('chat.send', { sessionId: 'h1', text: 'x' })).toBe('API_KEY_REQUIRED');
  });

  describe('before what the SDK answers with', () => {
    /** Turns `from` to `to` of the chat, as `addHistory` names them. */
    const turns = (id: string, from: number, to: number): SessionMessage[] => {
      const all = new FakeAdapter();
      addHistory(all, id, to + 1);
      return all.sessions.get(id)!.messages.slice(from * 2);
    };
    /** Turn 4 on is what the SDK gives; 2-3 and 0-1 are the parts before. */
    const long = () => {
      const adapter = new FakeAdapter();
      addHistory(adapter, 'long', 6);
      adapter.sessions.get('long')!.messages.splice(0, 8);
      const parts = new Map([
        ['long-u4', { messages: turns('long', 2, 3), more: true, leftBytes: 500 }],
        ['long-u2', { messages: turns('long', 0, 1), more: false, leftBytes: 0 }],
      ]);
      const read = adapter.getSessionMessages.bind(adapter);
      vi.spyOn(adapter, 'getSessionMessages').mockImplementation(async (...args) => {
        const messages = await read(...args);
        markPartial(messages);
        return messages;
      });
      const earlier = vi.fn(async (_id: string, before: string) => parts.get(before));
      return { adapter: Object.assign(adapter, { getEarlierMessages: earlier }), earlier };
    };
    type Page = { items: ChatItem[]; hasMore: boolean; leftBytes?: number };
    const before = (beforeItemId: string, limit = 3) =>
      ok<Page>('chat.older', { sessionId: 'long', beforeItemId, limit });

    it('chat.older goes on through every earlier part to the first message', async () => {
      const { adapter, earlier } = long();
      await start(adapter);
      const opened = await ok<Opened>('chat.open', { sessionId: 'long', tail: 50 });
      expect(ids(opened.items)[0]).toBe('long-u4');
      expect(opened.hasMore).toBe(true);
      const seen: string[] = [];
      let first = 'long-u4';
      for (let more = true; more;) {
        const page = await before(first);
        seen.unshift(...ids(page.items));
        first = page.items[0]!.id;
        more = page.hasMore;
      }
      expect(seen).toEqual(
        [0, 1, 2, 3].flatMap((n) => [`long-u${n}`, `long-a${n}`, `turn-end:long-a${n}`]),
      );
      expect(earlier).toHaveBeenCalledTimes(2); // a part is read once for all its pages
    });

    it('reads the part again when it is no longer held', async () => {
      const { adapter, earlier } = long();
      earlier.mockImplementation(async (_id, uuid) =>
        uuid === 'long-a3' || uuid === 'long-u3'
          ? { messages: turns('long', 2, 2), more: true, leftBytes: 500 }
          : undefined,
      );
      await start(adapter);
      const page = await before('turn-end:long-a3', 2);
      expect(ids(page.items)).toEqual(['long-a2', 'turn-end:long-a2']);
      expect(page).toMatchObject({ hasMore: true, leftBytes: 500 });
      expect(await code('chat.older', { sessionId: 'long', beforeItemId: 'nope', limit: 3 })).toBe(
        'NOT_FOUND',
      );
    });

    it('offers nothing more for a chat the SDK gives whole', async () => {
      const { adapter, earlier } = long();
      addHistory(adapter, 'short', 1);
      vi.mocked(adapter.getSessionMessages).mockRestore();
      await start(adapter);
      const opened = await ok<Opened>('chat.open', { sessionId: 'short', tail: 50 });
      expect(opened.hasMore).toBe(false);
      expect(
        await ok('chat.older', { sessionId: 'short', beforeItemId: 'short-u0', limit: 3 }),
      ).toEqual({ items: [], hasMore: false });
      expect(earlier).not.toHaveBeenCalled();
    });
  });

  it('bounds the history cache by size', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'a', 3);
    addHistory(adapter, 'b', 3);
    // Each chat is 6 items of ~10 chars: room for one, not two.
    await start(adapter, { historyCacheChars: 100 });
    const reads = vi.spyOn(adapter, 'getSessionMessages');
    await ok('chat.open', { sessionId: 'a', tail: 1 });
    await ok('chat.open', { sessionId: 'a', tail: 1 });
    expect(reads).toHaveBeenCalledTimes(1);
    await ok('chat.open', { sessionId: 'b', tail: 1 });
    await ok('chat.open', { sessionId: 'a', tail: 1 }); // evicted by b
    expect(reads).toHaveBeenCalledTimes(3);
  });
});

describe('ids from a client that retries (a machine that is away)', () => {
  const M1 = '7b0c1f0e-5d1c-4f55-9a53-0a1b2c3d4e51';
  const M2 = '7b0c1f0e-5d1c-4f55-9a53-0a1b2c3d4e52';
  const S1 = '9d2f6a40-1c1b-4e8e-8f0a-5b6c7d8e9f01';
  const S2 = '9d2f6a40-1c1b-4e8e-8f0a-5b6c7d8e9f02';

  it('a repeated messageId is accepted once', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);

    await ok('chat.send', { sessionId: 'h1', text: 'once', messageId: M1 });
    const fake = adapter.lastSession();
    expect(fake.sent).toHaveLength(1);
    // The same id again (a retry after a lost answer): nothing more is sent.
    expect(await ok('chat.send', { sessionId: 'h1', text: 'once', messageId: M1 })).toEqual({
      queued: false,
    });
    expect(fake.sent).toHaveLength(1);
    expect(adapter.started).toHaveLength(1);
    // Another id, or none, goes through.
    await ok('chat.send', { sessionId: 'h1', text: 'twice', messageId: M2 });
    await ok('chat.send', { sessionId: 'h1', text: 'no id' });
    expect(fake.sent).toHaveLength(3);
  });

  it('a messageId is remembered across a service restart', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    await ok('chat.send', { sessionId: 'h1', text: 'once', messageId: M1 });
    await svc!.close();
    svc = undefined;

    const again = new FakeAdapter();
    addHistory(again, 'h1', 1);
    await start(again);
    await ok('chat.send', { sessionId: 'h1', text: 'once', messageId: M1 });
    expect(again.started).toHaveLength(0);
  });

  it('a send that fails before reaching Claude does not keep its messageId', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    // The chat is not known yet: the send fails, and a retry must not be swallowed.
    expect(await code('chat.send', { sessionId: 'late', text: 'hi', messageId: M1 })).toBe(
      'NOT_FOUND',
    );
    addHistory(adapter, 'late', 1);
    await ok('chat.send', { sessionId: 'late', text: 'hi', messageId: M1 });
    expect(adapter.lastSession().sent).toHaveLength(1);
  });

  it('a retry while the first try waits on the resume is not answered as delivered', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'held', 1);
    const busy = JSON.stringify([
      { pid: 7, cwd: dir, kind: 'interactive', startedAt: 1, sessionId: 'held', status: 'busy' },
    ]);
    let agents: () => Promise<string> = async () => '[]';
    await start(adapter, { externalRun: () => agents() });
    let open!: () => void;
    const gate = new Promise<string>((resolve) => {
      open = () => resolve(busy);
    });
    agents = () => gate;

    const first = call('chat.send', { sessionId: 'held', text: 'hi', messageId: M1 });
    const retry = call('chat.send', { sessionId: 'held', text: 'hi', messageId: M1 });
    await settle();
    open();
    // The first try fails; the retry must fail too, not be told the message went out.
    expect((await first).error?.code).toBe('RESUME_BLOCKED');
    expect((await retry).error?.code).toBe('RESUME_BLOCKED');
    expect(adapter.started).toHaveLength(0);
    // Once the chat is free, the same id goes through.
    agents = async () => '[]';
    await ok('chat.send', { sessionId: 'held', text: 'hi', messageId: M1 });
    expect(adapter.lastSession().sent).toHaveLength(1);
  });

  it('chat.create with the id of a chat in another folder is refused', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, S1, 1);
    await start(adapter);
    expect(
      await code('chat.create', { cwd: join(dir, 'elsewhere'), text: 'hi', sessionId: S1 }),
    ).toBe('INVALID_PARAMS');
    expect(adapter.started).toHaveLength(0);
  });

  it('messageIds older than 30 days are dropped at start', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    await svc!.close();
    svc = undefined;
    const raw = new DatabaseSync(join(dir, 'data', 'threadgarden.db'));
    const day = 24 * 60 * 60 * 1000;
    const ins = raw.prepare('INSERT INTO received_messages (id, session_id, at) VALUES (?, ?, ?)');
    ins.run(M1, 'h1', Date.now() - 31 * day);
    ins.run(M2, 'h1', Date.now() - 29 * day);
    raw.close();

    const again = new FakeAdapter();
    addHistory(again, 'h1', 1);
    await start(again);
    await ok('chat.send', { sessionId: 'h1', text: 'old', messageId: M1 });
    expect(again.lastSession().sent).toHaveLength(1);
    await ok('chat.send', { sessionId: 'h1', text: 'recent', messageId: M2 });
    expect(again.lastSession().sent).toHaveLength(1);
  });

  it('chat.create with a client sessionId uses it', async () => {
    const adapter = new FakeAdapter();
    await start(adapter);
    expect(await ok('chat.create', { cwd: dir, text: 'hi', sessionId: S1 })).toEqual({
      sessionId: S1,
    });
    expect(adapter.lastSession().options.sessionId).toBe(S1);
  });

  it('chat.create with an existing sessionId returns it and creates nothing', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, S1, 1);
    await start(adapter);
    // A chat in the history ...
    expect(await ok('chat.create', { cwd: dir, text: 'hi', sessionId: S1 })).toEqual({
      sessionId: S1,
    });
    expect(adapter.started).toHaveLength(0);
    // ... and a live one.
    await ok('chat.create', { cwd: dir, text: 'first', sessionId: S2 });
    expect(await ok('chat.create', { cwd: dir, text: 'again', sessionId: S2 })).toEqual({
      sessionId: S2,
    });
    expect(adapter.started).toHaveLength(1);
  });

  it('chat.wake resumes without sending', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'h1', 1);
    await start(adapter);
    expect(await ok('chat.wake', { sessionId: 'h1' })).toEqual({});
    expect(adapter.lastSession().options.resume).toBe('h1');
    expect(adapter.lastSession().sent).toEqual([]);
  });

  it('chat.wake honours a blocked resume check', async () => {
    const adapter = new FakeAdapter();
    addHistory(adapter, 'held', 1);
    await start(adapter, {
      externalRun: async () =>
        JSON.stringify([
          {
            pid: 7,
            cwd: dir,
            kind: 'interactive',
            startedAt: 1,
            sessionId: 'held',
            status: 'busy',
          },
        ]),
    });
    expect(await code('chat.wake', { sessionId: 'held' })).toBe('RESUME_BLOCKED');
    expect(adapter.started).toHaveLength(0);
  });

  it('the away capability is offered', async () => {
    await start(new FakeAdapter());
    const hello = await ok<{ machine: { capabilities: string[] } }>('hello', {
      protocolVersion: PROTOCOL_VERSION,
      client: 't',
    });
    expect(hello.machine.capabilities).toContain('away');
  });
});

it('does not repeat the Codex handoff after an unchanged idle reclaim while the shared runtime answers', async () => {
  let runtime: () => Promise<ExternalSession[]> = async () => [];
  const adapter = Object.assign(new FakeAdapter(), {
    requireCodex: async () => {},
    externalSessions: () => runtime(),
  });
  const id = 'codex-11111111-2222-4333-8444-555555555555';
  addHistory(adapter, id, 1);
  let offset = 0;
  await start(adapter, { clock: () => Date.now() + offset });
  // Not loaded in the shared runtime still can't rule out a standalone Codex process.
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({ status: 'unverified' });
  // First handoff is explicitly accepted, as the UI's Continue here action does.
  await ok('chat.send', { sessionId: id, text: 'Take over here' });
  const info = adapter.sessions.get(id)!.info;
  info.lastModified = Date.now();
  info.fileSize = 100;
  // The runtime's own view at reclaim is a separate object from the fresh read.
  const ownView = { lastModified: info.lastModified, fileSize: 100 };
  adapter.lastSession().historyInfo = () => ({ ...ownView });
  adapter.lastSession().emit(result('done'));
  await settle();
  expect(svc!.host!.reclaimIdle(Date.now() + 16 * 60_000)).toBe(1);
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({
    status: 'ok',
    recentlyModified: false,
  });
  // The runtime can't be reached: nothing is known about other clients, so ask.
  runtime = async () => {
    throw new Error('socket refused');
  };
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({ status: 'unverified' });
  runtime = async () => [];
  await ok('chat.send', { sessionId: id, text: 'Back after a break' });
  expect(adapter.started).toHaveLength(2);
  adapter.lastSession().historyInfo = () => ({ ...ownView });
  adapter.lastSession().emit(result('done-again'));
  await settle();
  svc!.host!.reclaimIdle(Date.now() + 16 * 60_000);
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({ status: 'ok' });
  // A turn made elsewhere since the reclaim, seen once the matched read stops standing.
  info.lastModified++;
  offset += RESUME_VERIFIED_MS;
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({ status: 'unverified' });
  info.lastModified--;
  await ok('chat.end', { sessionId: id });
  expect(await ok('chat.resumeCheck', { sessionId: id })).toMatchObject({ status: 'unverified' });
});
