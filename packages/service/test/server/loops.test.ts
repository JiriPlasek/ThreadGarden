/** Loops that outlive a restart, against the real service wiring and a fake adapter. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AUTO_RESUME_TEXT,
  LIMIT_RESET_MARGIN_MS,
  type ChatItem,
  type ChatSummary,
  type ScheduledSend,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CARRIED_NOTE, LATE_RUN_NOTE, MIN_GAP_MS } from '../../src/chat/loops.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { DB_FILE } from '../../src/migrate-data-dir.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { assistantText, result, sdk, settle } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';

const MIN = 60_000;
const LOOP = '/loop check CI';

let dir: string;
let svc: ServiceHandle | undefined;
let adapter: FakeAdapter;
let now: number;
let ticks: (() => void)[];
let nextId = 1;
/** What `claude agents` lists. */
let terminal = '[]';

const start = async () => {
  ticks = [];
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.335' },
    externalRun: async () => terminal,
    sessionEnv: { PATH: '/usr/bin' },
    installSignalHandlers: false,
    clock: () => now,
    setInterval: (fn) => {
      ticks.push(fn);
      return 1 as unknown as NodeJS.Timeout;
    },
    clearInterval: () => {},
  });
  // Indexed, wherever the chat was put.
  await eventually(async () => {
    const n = await ok<Record<string, number>>('places.counts', {});
    return n.active! + n.onHold! + n.archived! === adapter.sessions.size;
  });
};
const stop = async () => {
  await svc?.close();
  svc = undefined;
};
const shutdown = async (p: { quit?: true } = {}) => {
  const closed = new Promise<void>((resolve) => svc!.onClosed(resolve));
  await ok('service.shutdown', { stopAll: true, ...p });
  await closed;
  svc = undefined;
};

const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = (await svc!.router.dispatch(
    { id: nextId++, method, params },
    { clientId: 't', origin: 'local' },
  )) as { result?: unknown; error?: { code: string; message: string } };
  if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};
const sends = async () => (await ok<{ items: ScheduledSend[] }>('scheduled.list', {})).items;
const notes = async () =>
  (await ok<{ items: ChatItem[] }>('chat.open', { sessionId: 'h1', tail: 50 })).items.flatMap(
    (i) => (i.kind === 'system' ? [i.text] : []),
  );
/** The texts handed to the chat's newest process. */
const texts = () =>
  adapter.lastSession().sent.map((m) => {
    const c = m.message.content;
    return typeof c === 'string' ? c : c.map((b) => (b.type === 'text' ? b.text : '')).join('');
  });

/** The model calls one of the timer tools in the running turn. */
const call = (name: string, input: unknown, out: unknown) => {
  const id = `t-${nextId++}`;
  const fake = adapter.lastSession();
  fake.emit(
    sdk({
      type: 'assistant',
      uuid: `a-${id}`,
      session_id: 'h1',
      parent_tool_use_id: null,
      message: {
        id: `msg-${id}`,
        role: 'assistant',
        model: 'claude-x',
        content: [{ type: 'tool_use', id, name, input }],
      },
    }),
  );
  fake.emit(
    sdk({
      type: 'user',
      uuid: `u-${id}`,
      session_id: 'h1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
      },
      tool_use_result: out,
    }),
  );
};
const wakeIn = (ms: number) =>
  call('ScheduleWakeup', { delaySeconds: ms / 1000, prompt: LOOP }, { scheduledFor: now + ms });
/** The turn ends; `own`: one a message of ours started. */
const end = async (own: boolean, extra: Record<string, unknown> = {}) => {
  adapter
    .lastSession()
    .emit(result(`r-${nextId++}`, { ...(own ? { user_message_uuids: ['m'] } : {}), ...extra }));
  await settle();
};
const refuse = async (own: boolean): Promise<number> => {
  const resetsAt = Math.floor(now / 1000) + 3600;
  const fake = adapter.lastSession();
  fake.emit(
    sdk({
      type: 'rate_limit_event',
      uuid: `rl-${nextId++}`,
      session_id: 'h1',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt },
    }),
  );
  fake.emit(
    sdk({
      type: 'assistant',
      uuid: `refused-${nextId++}`,
      session_id: 'h1',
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
  await end(own, { is_error: true });
  return resetsAt * 1000;
};
/** A loop of chat h1 whose next wake-up is 10 minutes away, its first turn over. */
const loop = async () => {
  await ok('chat.send', { sessionId: 'h1', text: LOOP });
  wakeIn(10 * MIN);
  await end(true);
};
const tick = async () => {
  ticks[0]!();
  await settle();
};
const resumed = (n: number) => eventually(() => adapter.started.length === n);

describe('loops that outlive a restart (service)', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'threadgarden-loops-'));
    adapter = new FakeAdapter();
    adapter.sessions.set('h1', {
      info: { sessionId: 'h1', summary: 'Chat h1', lastModified: 1_700_000_000_000, cwd: dir },
      messages: [
        {
          type: 'user',
          uuid: 'h1-u0',
          session_id: 'h1',
          message: { role: 'user', content: 'question' },
          parent_tool_use_id: null,
          parent_agent_id: null,
        } as SessionMessage,
      ],
    });
    now = Date.now();
    terminal = '[]';
    await start();
  });
  afterEach(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['a restart or an update', () => shutdown()],
    ['a crash or a reboot', () => stop()],
  ])('%s: the chat resumes by itself and its loop goes on, once', async (_name, goDown) => {
    await loop();
    await goDown();
    now += 2 * MIN;
    await start();
    await resumed(2);
    expect(adapter.lastSession().options.resume).toBe('h1');
    await eventually(async () => (await notes()).includes(CARRIED_NOTE));
    await tick();
    expect(texts()).toEqual([]);
    now += 8 * MIN;
    await tick();
    await eventually(() => texts().length === 1);
    expect(texts()).toEqual([LOOP]);
    expect(await notes()).not.toContain(LATE_RUN_NOTE);
    // From here the new process has its own timer.
    wakeIn(10 * MIN);
    await end(true);
    now += 10 * MIN;
    await tick();
    expect(texts()).toHaveLength(1);
  });

  it('a wake-up missed meanwhile runs at the start, once', async () => {
    await loop();
    await stop();
    now += 5 * 60 * MIN;
    await start();
    await eventually(() => adapter.started.length === 2 && texts().length === 1);
    expect(texts()).toEqual([LOOP]);
    await eventually(async () => (await notes()).includes(LATE_RUN_NOTE));
  });

  it("a run doesn't mark the chat seen, nor take it off hold", async () => {
    await loop();
    await ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'onHold' });
    await stop();
    now += 60 * MIN;
    await start();
    await eventually(() => adapter.started.length === 2 && texts().length === 1);
    const held = await ok<{ items: { sessionId: string }[] }>('sessions.list', {
      place: { kind: 'onHold' },
      limit: 10,
    });
    expect(held.items.map((i) => i.sessionId)).toEqual(['h1']);
  });

  it.each([
    ['ending the session', () => ok('chat.end', { sessionId: 'h1' })],
    ['Stop all work', () => ok('work.stopAll', {})],
    [
      'archiving (a chat whose process died)',
      async () => {
        adapter.lastSession().end(new Error('killed'));
        await settle();
        await ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'archived' });
      },
    ],
  ])('%s ends the loop for good', async (_name, act) => {
    await loop();
    await act();
    await stop();
    now += 60 * MIN;
    await start();
    await settle();
    expect(adapter.started).toHaveLength(1);
  });

  describe('a scheduled prompt that ended with the chat', () => {
    const cron = (id: string, prompt: string) =>
      call(
        'CronCreate',
        { cron: '*/10 * * * *', prompt, recurring: true },
        { id, recurring: true, durable: false, nextFireAt: now + 10 * MIN },
      );
    /** The process's timer is about to run `prompt`. */
    const fires = (prompt: string) =>
      adapter.lastSession().options.mayRun?.(prompt, 'schedule_wakeup');

    it.each([
      ['End session', () => ok('chat.end', { sessionId: 'h1' })],
      ['Stop all work', () => ok('work.stopAll', {})],
      ['Quit completely', () => shutdown({ quit: true }).then(start)],
    ])('%s: it stays ended, though Claude Code brings it back', async (_name, act) => {
      await ok('chat.send', { sessionId: 'h1', text: 'watch CI' });
      cron('j1', 'check CI');
      await end(true);
      expect(await ok('move.check', { sessionId: 'h1' })).toMatchObject({ busy: 'loop' });
      await act();
      await ok('chat.send', { sessionId: 'h1', text: 'something else' });
      await end(true);
      expect(adapter.started).toHaveLength(2);
      expect(await fires('check CI')).toBe(false);
      expect(await ok('move.check', { sessionId: 'h1' })).not.toHaveProperty('busy', 'loop');
      // A new one in the same chat is a loop like any other.
      await ok('chat.send', { sessionId: 'h1', text: 'watch the deploy' });
      cron('j2', 'check the deploy');
      await end(true);
      expect(await fires('check the deploy')).toBe(true);
      expect(await fires('check CI')).toBe(false);
      expect(await ok('move.check', { sessionId: 'h1' })).toMatchObject({ busy: 'loop' });
    });
  });

  it("a chat's summary says it has a loop, until that ends", async () => {
    const loopOf = async () =>
      (await ok<{ summary: ChatSummary }>('chat.open', { sessionId: 'h1', tail: 1 })).summary.loop;
    await ok('chat.send', { sessionId: 'h1', text: 'hello' });
    await end(true);
    expect(await loopOf()).toBeUndefined();
    await loop();
    expect(await loopOf()).toBe(true);
    await ok('chat.send', { sessionId: 'h1', text: 'stop it' });
    call('ScheduleWakeup', { stop: true }, { stopped: true });
    await end(true);
    expect(await loopOf()).toBeUndefined();
  });

  it('a chat that went on in a terminal or an older Threadgarden meanwhile keeps its loop ended', async () => {
    await loop();
    await stop();
    now += 60 * MIN;
    adapter.sessions.get('h1')!.info.lastModified = now - 30 * MIN;
    await start();
    await settle();
    await tick();
    expect(adapter.started).toHaveLength(1);
  });

  it('refuses to hide a durable loop after its process died', async () => {
    Object.assign(adapter, { requireCodex: async () => {} });
    await loop();
    adapter.lastSession().end(new Error('killed'));
    await settle();
    expect(svc!.host!.get('h1')?.live).toBe(false);
    const params = { sessionId: 'h1', targetSessionId: 'codex-' + randomUUID() };
    await expect(ok('chat.switchAgent', params)).rejects.toThrow('End this chat’s /loop');
    expect(adapter.started).toHaveLength(1);
    await ok('chat.end', { sessionId: 'h1' });
    expect(await ok('chat.switchAgent', params)).toEqual({ sessionId: params.targetSessionId });
  });

  it('so does one an older Threadgarden archived', async () => {
    await loop();
    await stop();
    const raw = new DatabaseSync(join(dir, 'data', DB_FILE));
    raw.exec('DELETE FROM chat_loops');
    raw.close();
    await start();
    await ok('chat.setBucket', { sessionIds: ['h1'], bucket: 'archived' });
    await stop();
    // As the older one leaves it: archived, with the loop still there.
    const again = new DatabaseSync(join(dir, 'data', DB_FILE));
    again
      .prepare(
        `INSERT INTO chat_loops (session_id, id, kind, prompt, due_at, expires_at)
         VALUES ('h1', 'wake', 'wake', ?, ?, ?)`,
      )
      .run(LOOP, now + 10 * MIN, now + 1000 * MIN);
    again.close();
    await start();
    await settle();
    await tick();
    expect(adapter.started).toHaveLength(1);
  });

  describe('a sign-in that fails', () => {
    const failLogin = async (own: boolean) => {
      adapter.lastSession().emit(
        sdk({
          type: 'assistant',
          uuid: `login-${nextId++}`,
          session_id: 'h1',
          parent_tool_use_id: null,
          error: 'authentication_failed',
          message: {
            id: `msg-${nextId}`,
            role: 'assistant',
            model: '<synthetic>',
            content: [{ type: 'text', text: 'Please run /login' }],
          },
        }),
      );
      await end(own, { is_error: true });
    };
    const expired = async () => (await ok<{ expired: boolean }>('claude.account', {})).expired;

    it("in this chat only is not asked again and again when another chat's turn works", async () => {
      await loop();
      const mine = adapter.lastSession();
      const { sessionId: other } = await ok<{ sessionId: string }>('chat.create', {
        cwd: dir,
        text: 'hello',
      });
      const others = adapter.lastSession();
      const failsIn = async (s: typeof mine) => {
        s.emit(
          sdk({
            type: 'assistant',
            uuid: `login-${nextId++}`,
            session_id: s === mine ? 'h1' : other,
            parent_tool_use_id: null,
            error: 'authentication_failed',
            message: { id: `m-${nextId}`, role: 'assistant', model: '<synthetic>', content: [] },
          }),
        );
        s.emit(result(`r-${nextId++}`, { is_error: true }));
        await settle();
      };
      now += 10 * MIN;
      await failsIn(mine);
      await failsIn(others);
      // The other chat works again: the machine counts as signed in.
      others.emit(assistantText('o1', 'hi'));
      others.emit(result(`r-${nextId++}`, { num_turns: 1, user_message_uuids: ['o'] }));
      await settle();
      for (let i = 0; i < 10; i++) {
        now += MIN;
        await tick();
        if (mine.sent.length > 1) await failsIn(mine);
      }
      expect(mine.sent).toHaveLength(1);
    });

    it('is not over with a command Claude Code runs itself', async () => {
      await loop();
      now += 10 * MIN;
      await failLogin(false);
      expect(await expired()).toBe(true);
      await end(true, { num_turns: 0 });
      expect(await expired()).toBe(true);
      await end(true, { num_turns: 1 });
      expect(await expired()).toBe(false);
    });
  });

  it('quitting completely ends it too', async () => {
    await loop();
    await shutdown({ quit: true });
    now += 60 * MIN;
    await start();
    await settle();
    expect(adapter.started).toHaveLength(1);
  });

  it('a chat whose loop was carried on still refuses to move', async () => {
    await loop();
    await stop();
    await start();
    await resumed(2);
    await eventually(async () => (await notes()).includes(CARRIED_NOTE));
    expect(await ok('move.check', { sessionId: 'h1' })).toMatchObject({ busy: 'loop' });
  });

  it('a chat whose process died comes back with its loop', async () => {
    await loop();
    adapter.lastSession().end(new Error('killed'));
    await settle();
    await tick();
    await resumed(2);
    now += 10 * MIN;
    await tick();
    await eventually(() => texts().length === 1);
    expect(texts()).toEqual([LOOP]);
  });

  describe('with a usage limit', () => {
    /** The wake-up's own turn is refused. */
    const cutLoop = async (): Promise<number> => {
      await loop();
      now += 10 * MIN;
      const reset = await refuse(false);
      await eventually(async () => (await sends()).length === 1);
      return reset;
    };

    it('the loop goes on after the reset, by one message', async () => {
      const reset = await cutLoop();
      expect(await sends()).toMatchObject([{ auto: true, text: LOOP }]);
      now = reset + LIMIT_RESET_MARGIN_MS;
      await tick();
      await eventually(() => texts().length === 2);
      expect(texts()).toEqual([LOOP, LOOP]);
      adapter.lastSession().emit(assistantText('a1', 'Nothing new.'));
      wakeIn(10 * MIN);
      await end(true);
      await tick();
      expect(texts()).toHaveLength(2);
      expect(await sends()).toEqual([]);
    });

    it('also when the service restarts while it waits', async () => {
      const reset = await cutLoop();
      await stop();
      now = reset + 60 * MIN;
      await start();
      await eventually(() => adapter.lastSession() !== undefined && texts().length === 1);
      await tick();
      expect(texts()).toEqual([LOOP]);
      adapter.lastSession().emit(assistantText('a1', 'Nothing new.'));
      await end(true);
      await tick();
      expect(texts()).toHaveLength(1);
    });

    it('also when the service stops between the prompt and the first reply', async () => {
      const reset = await cutLoop();
      now = reset + LIMIT_RESET_MARGIN_MS;
      await tick();
      await eventually(() => texts().length === 2);
      await shutdown();
      now += 5 * MIN;
      await start();
      await eventually(() => adapter.started.length === 2 && texts().length === 1);
      expect(texts()).toEqual([LOOP]);
      now += 5 * MIN;
      await tick();
      expect(texts()).toEqual([LOOP]);
    });

    it('also when its process dies there', async () => {
      const reset = await cutLoop();
      now = reset + LIMIT_RESET_MARGIN_MS;
      await tick();
      await eventually(() => texts().length === 2);
      adapter.lastSession().end(new Error('killed'));
      await settle();
      now += 2 * MIN;
      await tick();
      await eventually(() => adapter.started.length === 2 && texts().length === 1);
      expect(texts()).toEqual([LOOP]);
      // The message that failed is settled by this run.
      await eventually(async () => (await sends()).length === 0);
    });

    it('also when the chat was open in a terminal at the reset', async () => {
      const reset = await cutLoop();
      await stop();
      terminal = JSON.stringify([
        {
          sessionId: 'h1',
          cwd: dir,
          kind: 'interactive',
          pid: 4242,
          startedAt: now,
          status: 'idle',
        },
      ]);
      now = reset + 60 * MIN;
      await start();
      await eventually(async () => (await sends())[0]?.state === 'failed');
      expect(adapter.started).toHaveLength(1);
      terminal = '[]';
      now += 2 * MIN;
      await eventually(async () => {
        await tick();
        return adapter.started.length === 2 && texts().length === 1;
      });
      expect(texts()).toEqual([LOOP]);
    });

    it('after Cancel, a restart before the reset does not bring the chat back', async () => {
      await cutLoop();
      await ok('scheduled.cancel', { id: (await sends())[0]!.id });
      await stop();
      now += 5 * MIN;
      await start();
      await settle();
      await tick();
      expect(adapter.started).toHaveLength(1);
      expect(await notes()).not.toContain(CARRIED_NOTE);
    });

    it('Cancel ends the waiting run', async () => {
      const reset = await cutLoop();
      await ok('scheduled.cancel', { id: (await sends())[0]!.id });
      now = reset + 60 * MIN;
      await tick();
      await tick();
      expect(texts()).toHaveLength(1);
    });

    it("a cut-off message of the user's goes on first, then the loop", async () => {
      await loop();
      await ok('chat.send', { sessionId: 'h1', text: 'fix the bug' });
      const reset = await refuse(true);
      now += 10 * MIN;
      await refuse(false);
      await eventually(async () => (await sends()).length === 1);
      expect(await sends()).toMatchObject([{ text: AUTO_RESUME_TEXT }]);
      now = reset + 60 * MIN;
      await tick();
      await eventually(() => texts().length === 3);
      adapter.lastSession().emit(assistantText('a1', 'Fixed.'));
      await end(true);
      now += MIN_GAP_MS;
      await tick();
      await eventually(() => texts().length === 4);
      expect(texts()).toEqual([LOOP, 'fix the bug', AUTO_RESUME_TEXT, LOOP]);
    });
  });
});
