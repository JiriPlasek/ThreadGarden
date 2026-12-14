/** Continuing chats after a usage limit, against the real service wiring and a fake adapter. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO_RESUME_TEXT,
  LIMIT_RESET_MARGIN_MS,
  type ChatItem,
  type ScheduledSend,
  type UsageState,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LATE_RESUME_NOTE, startService, type ServiceHandle } from '../../src/main.js';
import { openDb } from '../../src/history/db.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { CHAT_STOPPED, STOPPED_WHILE_SENDING } from '../../src/usage/scheduled.js';
import { assistantText, result, sdk, settle } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';

let dir: string;
let svc: ServiceHandle | undefined;
let adapter: FakeAdapter;
let now: number;
let ticks: (() => void)[];
let nextId = 1;
/** What the check for other processes of a chat waits for, before a chat is resumed. */
let external: Promise<void>;

const addHistory = (sessionId: string) => {
  adapter.sessions.set(sessionId, {
    info: { sessionId, summary: `Chat ${sessionId}`, lastModified: 1_700_000_000_000, cwd: dir },
    messages: [
      {
        type: 'user',
        uuid: `${sessionId}-u0`,
        session_id: sessionId,
        message: { role: 'user', content: 'question' },
        parent_tool_use_id: null,
        parent_agent_id: null,
      } as SessionMessage,
    ],
  });
};

const start = async () => {
  ticks = [];
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => {
      await external;
      return '[]';
    },
    sessionEnv: { PATH: '/usr/bin' },
    installSignalHandlers: false,
    clock: () => now,
    setInterval: (fn) => {
      ticks.push(fn);
      return 1 as unknown as NodeJS.Timeout;
    },
    clearInterval: () => {},
  });
  await eventually(
    async () => (await ok<{ all: number }>('places.counts', {})).all === adapter.sessions.size,
  );
};
const stop = async () => {
  await svc?.close();
  svc = undefined;
};

const call = (method: string, params: unknown) =>
  svc!.router.dispatch(
    { id: nextId++, method, params },
    { clientId: 't', origin: 'local' },
  ) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;
const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await call(method, params);
  if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};
const sends = async () => (await ok<{ items: ScheduledSend[] }>('scheduled.list', {})).items;
const refusal = async () => (await ok<UsageState>('usage.get', {})).refused[0];

/** The limit refuses the chat's running turn; its reset is an hour away. */
const refuse = async (sessionId = 'h1'): Promise<number> => {
  const resetsAt = Math.floor(now / 1000) + 3600;
  const fake = adapter.lastSession();
  fake.emit(
    sdk({
      type: 'rate_limit_event',
      uuid: `rl-${nextId++}`,
      session_id: sessionId,
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt },
    }),
  );
  fake.emit(
    sdk({
      type: 'assistant',
      uuid: `refused-${nextId++}`,
      session_id: sessionId,
      parent_tool_use_id: null,
      error: 'rate_limit',
      message: {
        id: `msg-${nextId}`,
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: "You've hit your limit" }],
      },
    }),
  );
  fake.emit(result(`r-${nextId++}`, { is_error: true }));
  await settle();
  return resetsAt * 1000;
};
const cutOff = async (): Promise<number> => {
  await ok('chat.send', { sessionId: 'h1', text: 'go' });
  const reset = await refuse();
  await eventually(async () => (await sends()).length === 1);
  return reset;
};

describe('continuing after a usage limit (service)', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'threadgarden-auto-resume-'));
    adapter = new FakeAdapter();
    now = Date.now();
    external = Promise.resolve();
    addHistory('h1');
    await start();
  });
  afterEach(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('sends the chat a message at the reset, and is done once it is answered', async () => {
    const reset = await cutOff();
    expect(await sends()).toMatchObject([
      { sessionId: 'h1', auto: true, state: 'pending', sendAt: reset + LIMIT_RESET_MARGIN_MS },
    ]);
    const fake = adapter.lastSession();
    now = reset + LIMIT_RESET_MARGIN_MS;
    ticks[0]!();
    await eventually(() => fake.sent.length === 2);
    const opened = await ok<{ items: ChatItem[] }>('chat.open', { sessionId: 'h1', tail: 10 });
    expect(opened.items.at(-1)).toMatchObject({ kind: 'user', text: AUTO_RESUME_TEXT });
    fake.emit(assistantText('a1', 'On it.'));
    fake.emit(result('r2'));
    await eventually(async () => (await sends()).length === 0);
    expect(await refusal()).toBeUndefined();
  });

  it.each([false, true])(
    'switching agents cancels the source auto-resume, restart=%s',
    async (restart) => {
      Object.assign(adapter, { requireCodex: async () => {} });
      const reset = await cutOff();
      const source = adapter.lastSession();
      if (restart) {
        await stop();
        await start();
      }
      expect(await sends()).toMatchObject([{ auto: true, state: 'pending' }]);
      await ok('chat.switchAgent', { sessionId: 'h1', targetSessionId: 'codex-' + randomUUID() });
      const target = adapter.lastSession();
      expect(await sends()).toEqual([]);
      const stale = await call('scheduled.create', {
        sessionId: 'h1',
        text: AUTO_RESUME_TEXT,
        whenLimitResets: true,
        auto: true,
      });
      expect(stale.error?.code).toBe('INACTIVE_AGENT');
      now = reset + LIMIT_RESET_MARGIN_MS;
      ticks[0]!();
      await settle();
      expect(await sends()).toEqual([]);
      expect(source.sent).toHaveLength(1);
      expect(target.sent).toHaveLength(0);
      expect(adapter.started).toHaveLength(2);
    },
  );

  it('Cancel, then Continue at reset', async () => {
    await cutOff();
    await ok('scheduled.cancel', { id: (await sends())[0]!.id });
    expect(await refusal()).toMatchObject({ sessionId: 'h1', canResume: true });
    const again = await ok<ScheduledSend>('scheduled.create', {
      sessionId: 'h1',
      text: AUTO_RESUME_TEXT,
      whenLimitResets: true,
      auto: true,
    });
    expect(again).toMatchObject({ auto: true, state: 'pending' });
    expect(await sends()).toHaveLength(1);
  });

  it.each([
    ['Stop', () => ok('chat.interrupt', { sessionId: 'h1' })],
    ['ending the session', () => ok('chat.end', { sessionId: 'h1' })],
    ['Stop all work', () => ok('work.stopAll', {})],
    ['hold', () => ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'onHold' })],
    ['the setting turned off', () => ok('settings.set', { autoResume: false })],
    ['a new message', () => ok('chat.send', { sessionId: 'h1', text: 'never mind' })],
  ])('%s removes it', async (_name, act) => {
    await cutOff();
    await act();
    expect(await sends()).toEqual([]);
  });

  it('archiving or ending a chat that no process runs any more removes it too', async () => {
    for (const act of [
      () => ok('chat.end', { sessionId: 'h1' }),
      () => ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'archived' }),
    ]) {
      if (!svc) await start();
      await cutOff();
      await stop();
      await start();
      expect(await sends()).toHaveLength(1);
      await act();
      expect(await sends()).toEqual([]);
      await ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'active' });
    }
  });

  it('a chat whose history is deleted leaves nothing behind', async () => {
    await cutOff();
    await stop();
    // No process held it any more (the index keeps one that has).
    const db = openDb(join(dir, 'data', 'threadgarden.db'));
    db.raw.exec('DELETE FROM live_sessions');
    db.close();
    await start();
    expect(await sends()).toHaveLength(1);
    await stop();
    adapter.sessions.delete('h1');
    await start();
    await eventually(async () => (await sends()).length === 0);
  });

  it('a restart or an update keeps it; quitting does not', async () => {
    await cutOff();
    const closed = () => new Promise<void>((resolve) => svc!.onClosed(resolve));
    let gone = closed();
    await ok('service.shutdown', { stopAll: true });
    await gone;
    await start();
    expect(await sends()).toMatchObject([{ auto: true, state: 'pending' }]);
    expect(await refusal()).toMatchObject({ sessionId: 'h1' });
    gone = closed();
    await ok('service.shutdown', { stopAll: true, quit: true });
    await gone;
    await start();
    expect(await sends()).toEqual([]);
  });

  it.each([
    [
      'a restart or an update',
      async () => {
        const gone = new Promise<void>((resolve) => svc!.onClosed(resolve));
        await ok('service.shutdown', { stopAll: true });
        await gone;
      },
      CHAT_STOPPED,
    ],
    ['a stop', stop, STOPPED_WHILE_SENDING],
  ])('%s before Claude answered it: the chat says so afterwards', async (_name, goDown, error) => {
    const reset = await cutOff();
    const fake = adapter.lastSession();
    now = reset + LIMIT_RESET_MARGIN_MS;
    ticks[0]!();
    await eventually(() => fake.sent.length === 2);
    await goDown();
    await start();
    expect(await sends()).toMatchObject([{ auto: true, state: 'failed', error }]);
  });

  it('not running at the reset: it goes out at the next start, and the chat says so', async () => {
    const reset = await cutOff();
    await stop();
    now = reset + 3 * 3_600_000;
    await start();
    await eventually(() => adapter.started.length === 2 && adapter.lastSession().sent.length === 1);
    const opened = await ok<{ items: ChatItem[] }>('chat.open', { sessionId: 'h1', tail: 10 });
    expect(opened.items.some((i) => i.kind === 'system' && i.text === LATE_RESUME_NOTE)).toBe(true);
  });

  it('a turn the user stopped is not continued, though the limit refused it', async () => {
    await ok('chat.send', { sessionId: 'h1', text: 'go' });
    await ok('chat.interrupt', { sessionId: 'h1' });
    await refuse();
    expect(await sends()).toEqual([]);
    expect(await refusal()).toMatchObject({ canResume: true });
  });

  describe('chats that were live at the stop', () => {
    const ids = ['h1', 'h2', 'h3', 'h4', 'h5'];
    const auto = () => adapter.started.flatMap((f) => f.sent).length;
    /** Five chats the limit cut off, all with a process when the service stops; started after the reset. */
    const stoppedWithFive = async () => {
      await stop();
      for (const id of ids.slice(1)) addHistory(id);
      await start();
      let reset = 0;
      for (const id of ids) {
        await ok('chat.send', { sessionId: id, text: 'go' });
        reset = await refuse(id);
      }
      await eventually(async () => (await sends()).length === ids.length);
      await stop();
      adapter.started.length = 0;
      now = reset + 3_600_000;
    };

    it('continue three at a time', async () => {
      await stoppedWithFive();
      await start();
      await eventually(() => auto() >= 3);
      await settle();
      ticks[0]!();
      await settle();
      expect(auto()).toBe(3);
      const items = await sends();
      expect(items.filter((s) => s.state === 'failed')).toEqual([]);
      expect(items.filter((s) => s.state === 'sending')).toHaveLength(3);
      expect(items.filter((s) => s.waiting)).toHaveLength(2);
    });

    it.each([
      [
        'ending the session',
        async () => {
          for (const sessionId of ids) await ok('chat.end', { sessionId });
        },
      ],
      ['Stop all work', () => ok('work.stopAll', {})],
      ['the setting turned off', () => ok('settings.set', { autoResume: false })],
    ])('%s while they are being resumed withdraws the messages', async (_name, act) => {
      await stoppedWithFive();
      let checked!: () => void;
      external = new Promise((r) => (checked = r));
      await start();
      await settle();
      expect((await sends()).filter((s) => s.state === 'sending')).toHaveLength(3);
      await act();
      checked();
      await settle();
      ticks[0]!();
      await settle();
      expect(auto()).toBe(0);
      expect(adapter.started).toEqual([]);
      expect(await sends()).toEqual([]);
    });
  });

  it('changing the effort leaves it waiting', async () => {
    const reset = await cutOff();
    const fake = adapter.lastSession();
    await ok('chat.setEffort', { sessionId: 'h1', value: 'low' });
    fake.emit(result('effort', { num_turns: 0 }));
    await settle();
    expect(await sends()).toMatchObject([
      { auto: true, state: 'pending', sendAt: reset + LIMIT_RESET_MARGIN_MS },
    ]);
    expect(await refusal()).toMatchObject({ sessionId: 'h1' });
  });
});
