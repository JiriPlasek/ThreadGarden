/** processes.* through the router, over a real ProcessManager with a fake PTY. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventMsg, ProcessList, ProcessRun, ProcessView } from '@threadgarden/protocol';
import { migrate } from '../../src/history/migrations.js';
import { IDLE_EXIT_MS, startService, type ServiceHandle } from '../../src/main.js';
import { ProcessManager } from '../../src/processes/manager.js';
import { ProcessStore } from '../../src/processes/store.js';
import { registerProcessHandlers } from '../../src/server/handlers/processes.js';
import { Router, type HandlerCtx } from '../../src/server/router.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';

const timers = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
};
const DEV = { kind: 'script', file: 'package.json', name: 'dev' } as const;
const SECRET = 'hunter2-typed-into-a-prompt';

let base: string;
let chat: string;
let manager: ProcessManager | undefined;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'tg-proc-handlers-'));
  chat = path.join(base, 'app');
  mkdirSync(chat, { recursive: true });
  writeFileSync(
    path.join(chat, 'package.json'),
    JSON.stringify({ name: 'x', scripts: { dev: 'vite' } }),
  );
});
afterEach(() => {
  manager?.close();
  manager = undefined;
  rmSync(base, { recursive: true, force: true });
});

const setup = () => {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  const pty = fakePtyFactory();
  const events: EventMsg[] = [];
  let n = 0;
  manager = new ProcessManager({
    pty: pty.factory,
    line: (c) => ({ file: 'bash', args: ['-lc', c] }),
    env: { PATH: '/bin' },
    store: new ProcessStore(raw, 'linux'),
    platform: 'linux',
    emit: (e) => events.push(e),
    now: () => Date.now(),
    timers,
    killTree: { platform: 'linux', signal: () => {}, run: () => {} },
    newId: () => `run-${++n}`,
  });
  const logged: string[] = [];
  const router = new Router({ error: (msg) => void logged.push(msg) });
  registerProcessHandlers(router, {
    manager,
    cwdOf: async (id) => (id === 'chat1' ? chat : id === 'nofolder' ? null : undefined),
  });
  let id = 0;
  const call = async <T = unknown>(
    method: string,
    params: unknown,
    ctx: HandlerCtx = { clientId: 'local', origin: 'local' },
  ) =>
    (await router.dispatch({ id: ++id, method, params } as never, ctx)) as {
      result?: T;
      error?: { code: string; message: string };
    };
  return { pty, events, call, logged };
};

/** A connection: its own sends, and its close. */
const connection = (clientId: string) => {
  const got: EventMsg[] = [];
  const closers: (() => void)[] = [];
  const ctx: HandlerCtx = {
    clientId,
    origin: 'remote',
    send: (e) => void got.push(e),
    onClose: (cb) => void closers.push(cb),
  };
  const output = () =>
    got
      .filter((e) => e.event === 'process.output')
      .map((e) => (e.data as { data: string }).data)
      .join('');
  return { ctx, got, output, close: () => closers.forEach((cb) => cb()) };
};

const start = (call: ReturnType<typeof setup>['call'], sessionId = 'chat1') =>
  call<ProcessRun>('processes.start', { sessionId, folder: '', entry: DEV, cols: 80, rows: 24 });

describe('processes handlers: the chat folder', () => {
  it('persists agent access on the folder resolved from the chat and notifies other panels', async () => {
    const { call, events } = setup();
    const sessionId = 'chat1';
    const get = async () =>
      (await call<ProcessList>('processes.list', { sessionId })).result?.agentAccess;
    expect(await get()).toBe(false);
    const peer = connection('peer');
    expect(
      (await call('processes.setAgentAccess', { sessionId, enabled: true }, peer.ctx)).result,
    ).toEqual({});
    expect(events).toContainEqual({ event: 'processes.changed', data: {} });
    expect(await get()).toBe(true);
    for (const bad of [
      { sessionId: 'unknown', enabled: true },
      { sessionId, enabled: 'yes' },
      { sessionId, enabled: false, folder: '/unauthorized' },
    ])
      expect((await call('processes.setAgentAccess', bad)).error).toBeDefined();
    expect(await get()).toBe(true);
    await call('processes.setAgentAccess', { sessionId, enabled: false });
    expect(await get()).toBe(false);
  });

  it('a session this machine does not know, or one without a folder, is NO_PROJECT', async () => {
    const { call, pty } = setup();
    for (const sessionId of ['unknown', 'nofolder']) {
      expect((await start(call, sessionId)).error?.code, sessionId).toBe('NO_PROJECT');
      for (const [method, params] of [
        ['processes.list', { sessionId }],
        ['processes.detect', { sessionId, path: 'package.json' }],
        ['processes.saveCommand', { sessionId, name: 'serve', command: 'make serve' }],
        ['processes.deleteCommand', { sessionId, id: 'x' }],
      ] as const) {
        expect((await call(method, params)).error?.code, `${method} ${sessionId}`).toBe(
          'NO_PROJECT',
        );
      }
    }
    expect(() => pty.last()).toThrow('nothing spawned');
  });

  it("start runs in the chat's folder; list, detect and all see it", async () => {
    const { call, pty } = setup();
    const r = await start(call);
    expect(r.result).toMatchObject({ runId: 'run-1', name: 'dev', runFolder: chat });
    expect(pty.last().spawned.o.cwd).toBe(chat);
    const list = await call<ProcessList>('processes.list', { sessionId: 'chat1' });
    expect(list.result?.entries.map((e) => e.name)).toContain('dev');
    expect(list.result?.runs.map((x) => x.runId)).toEqual(['run-1']);
    const detect = await call<{ entries: { name: string }[] }>('processes.detect', {
      sessionId: 'chat1',
      path: 'package.json',
    });
    expect(detect.result?.entries.map((e) => e.name)).toEqual(['dev']);
    const all = await call<{ runs: ProcessRun[] }>('processes.all', {});
    expect(all.result?.runs.map((x) => x.runId)).toEqual(['run-1']);
  });

  it('saves and deletes a command in the chat folder', async () => {
    const { call } = setup();
    const saved = await call<{ id: string; name: string }>('processes.saveCommand', {
      sessionId: 'chat1',
      name: 'serve',
      command: 'make serve',
    });
    expect(saved.result).toMatchObject({ name: 'serve' });
    const list = await call<ProcessList>('processes.list', { sessionId: 'chat1' });
    expect(list.result?.entries.some((e) => e.kind === 'saved' && e.name === 'serve')).toBe(true);
    expect(
      await call('processes.deleteCommand', { sessionId: 'chat1', id: saved.result!.id }),
    ).toEqual({ id: expect.any(Number), result: {} });
  });
});

describe('processes handlers: a run', () => {
  it('input, resize and stop reach the PTY; input data is in no error', async () => {
    const { call, pty } = setup();
    const { result: run } = await start(call);
    expect(await call('processes.input', { runId: run!.runId, data: 'abc' })).toMatchObject({
      result: {},
    });
    await call('processes.resize', { runId: run!.runId, cols: 120, rows: 30 });
    expect(pty.last().written).toContain('abc');
    expect(pty.last().resizes).toEqual([{ cols: 120, rows: 30 }]);
    await call('processes.stop', { runId: run!.runId });
    expect(pty.last().written).toContain('\x03');

    // No such run, and a run that has ended.
    const unknown = await call('processes.input', { runId: 'nope', data: SECRET });
    expect(unknown.error?.code).toBe('PROCESS_NOT_FOUND');
    expect(JSON.stringify(unknown)).not.toContain(SECRET);
    pty.last().exit(0);
    const ended = await call('processes.input', { runId: run!.runId, data: SECRET });
    expect(ended.error?.code).toBe('PROCESS_NOT_RUNNING');
    expect(JSON.stringify(ended)).not.toContain(SECRET);
  });

  it('a native PTY failure is PROCESS_NOT_RUNNING, and its message never reaches the client', async () => {
    const { call, pty } = setup();
    const { result: run } = await start(call);
    pty.last().write = (data: string) => {
      throw new Error(`EIO writing ${data}`);
    };
    pty.last().resize = () => {
      throw new Error('EBADF resize');
    };
    const input = await call('processes.input', { runId: run!.runId, data: SECRET });
    expect(input.error?.code).toBe('PROCESS_NOT_RUNNING');
    expect(JSON.stringify(input)).not.toContain(SECRET);
    expect(JSON.stringify(input)).not.toContain('EIO');
    const resize = await call('processes.resize', { runId: run!.runId, cols: 90, rows: 20 });
    expect(resize.error).toMatchObject({ code: 'PROCESS_NOT_RUNNING' });
    expect(resize.error?.message).not.toContain('EBADF');
  });

  it("a native PTY failure during a restart's Ctrl+C is PROCESS_NOT_RUNNING, never logged", async () => {
    const { call, pty, logged } = setup();
    const { result: run } = await start(call);
    pty.last().write = () => {
      throw new Error('EIO writing');
    };
    const restart = await call('processes.restart', { runId: run!.runId, cols: 80, rows: 24 });
    expect(restart.error).toMatchObject({ code: 'PROCESS_NOT_RUNNING' });
    expect(restart.error?.message).not.toContain('EIO');
    expect(logged).toEqual([]);
  });

  it('get returns the run and its output, and later output goes to that connection only', async () => {
    const { call, pty, events } = setup();
    const { result: run } = await start(call);
    pty.last().emit('first\r\n');
    const a = connection('a');
    const b = connection('b');
    const view = await call<ProcessView>('processes.get', { runId: run!.runId }, a.ctx);
    expect(view.result?.run.runId).toBe(run!.runId);
    await vi.waitFor(async () => {
      const again = await call<ProcessView>('processes.get', { runId: run!.runId });
      expect(again.result?.output).toContain('first');
    });
    // `b` only reads, with no socket to watch from: an in-process call.
    await call('processes.all', {}, b.ctx);
    pty.last().emit('later\r\n');
    await vi.waitFor(() => expect(a.output()).toContain('later'));
    expect(b.output()).toBe('');
    // Output never goes to every client.
    expect(events.some((e) => e.event === 'process.output')).toBe(false);

    await call('processes.unwatch', { runId: run!.runId }, a.ctx);
    pty.last().emit('after unwatch\r\n');
    await vi.waitFor(async () => {
      const v = await call<ProcessView>('processes.get', { runId: run!.runId });
      expect(v.result?.output).toContain('after unwatch');
    });
    expect(a.output()).not.toContain('after unwatch');
  });

  it("a closed connection's watches go", async () => {
    const { call, pty } = setup();
    const { result: run } = await start(call);
    const a = connection('a');
    await call('processes.get', { runId: run!.runId }, a.ctx);
    a.close();
    pty.last().emit('gone\r\n');
    await vi.waitFor(async () => {
      const v = await call<ProcessView>('processes.get', { runId: run!.runId });
      expect(v.result?.output).toContain('gone');
    });
    expect(a.output()).toBe('');
  });

  it('get without a socket only reads; restart and dismiss go through', async () => {
    const { call, pty } = setup();
    const { result: run } = await start(call);
    const view = await call<ProcessView>('processes.get', { runId: run!.runId });
    expect(view.result?.run.state).toBe('running');
    expect((await call('processes.dismiss', { runId: run!.runId })).error?.code).toBe(
      'PROCESS_NOT_RUNNING',
    );
    const first = pty.last();
    const restarting = call<ProcessRun>('processes.restart', {
      runId: run!.runId,
      cols: 80,
      rows: 24,
    });
    await vi.waitFor(() => expect(first.written).toContain('\x03'));
    first.exit(130);
    const restarted = await restarting;
    expect(restarted.result).toMatchObject({ runId: 'run-2', state: 'running' });
    expect(pty.last()).not.toBe(first);
    pty.last().exit(0);
    expect(await call('processes.dismiss', { runId: 'run-2' })).toMatchObject({ result: {} });
    const all = await call<{ runs: ProcessRun[] }>('processes.all', {});
    expect(all.result?.runs).toEqual([]);
    expect((await call('processes.get', { runId: 'nope' })).error?.code).toBe('PROCESS_NOT_FOUND');
  });
});

describe('processes in the service', () => {
  let svc: ServiceHandle | undefined;
  afterEach(async () => {
    await svc?.close();
    svc = undefined;
  });

  /**
   * A desktop service with chat `h1` in the test's folder, its idle clock in the test's
   * hands. Calls go straight to its router: no socket, so no client ever holds it up.
   */
  const serve = async (sessionEnv: Record<string, string> = { PATH: '/usr/bin' }) => {
    const adapter = new FakeAdapter();
    adapter.sessions.set('h1', {
      info: { sessionId: 'h1', summary: 'Chat h1', lastModified: 1, fileSize: 1, cwd: chat },
      messages: [],
    });
    const fake = fakePtyFactory();
    const clock = { now: 0 };
    const ticks: (() => void)[] = [];
    const infos: string[] = [];
    const logger = {
      debug() {},
      info: (m: string) => void infos.push(m),
      warn() {},
      error() {},
      flush: async () => {},
    };
    const s = await startService({
      dataDir: path.join(base, 'data'),
      claudeConfigDir: path.join(base, 'claude'),
      adapter,
      claude: { path: '/bin/claude', version: '2.1.314' },
      externalRun: async () => '[]',
      sessionEnv,
      installSignalHandlers: false,
      logger,
      liveCount: () => 0,
      clock: () => clock.now,
      setInterval: (fn) => {
        ticks.push(fn);
        return ticks.length as unknown as NodeJS.Timeout;
      },
      clearInterval: () => {},
      shell: { pty: fake.factory, line: (c) => ({ file: 'sh', args: ['-c', c] }) },
    });
    svc = s;
    const closed = new Promise<void>((r) => s.onClosed(r));
    let id = 0;
    const call = async <T>(method: string, params: unknown): Promise<T> => {
      const r = (await s.router.dispatch({ id: ++id, method, params } as never, {
        clientId: 'in-process',
        origin: 'local',
      })) as { result?: T; error?: { code: string } };
      if (r.error) throw new Error(r.error.code);
      return r.result as T;
    };
    const startDev = () =>
      call<ProcessRun>('processes.start', {
        sessionId: 'h1',
        folder: '',
        entry: DEV,
        cols: 80,
        rows: 24,
      });
    /** The idle check, `ms` after the last one. */
    const tickAfter = (ms: number) => {
      clock.now += ms;
      ticks[0]!();
    };
    /** Closing starts in the tick itself: its first line is logged before anything awaits. */
    const idleExitBegun = () => infos.includes('stopping: idle for 30 minutes');
    return { s, fake, call, startDev, closed, tickAfter, idleExitBegun };
  };

  it('a running process keeps the desktop service from its idle exit, until it ends', async () => {
    const { fake, startDev, closed, tickAfter, idleExitBegun } = await serve();
    await startDev();
    // No client, no chat: only the process holds it.
    tickAfter(IDLE_EXIT_MS + 1);
    tickAfter(IDLE_EXIT_MS + 1);
    expect(idleExitBegun()).toBe(false);

    fake.last().exit(0);
    tickAfter(IDLE_EXIT_MS + 1);
    expect(idleExitBegun()).toBe(true);
    // However long closing takes on a busy machine (Windows CI): the test's own timeout bounds it.
    await closed;
    svc = undefined;
  });

  it("a process gets a chat's environment, without an inherited or Threadgarden's own API key", async () => {
    const sessionEnv: Record<string, string> = {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-inherited',
    };
    const { fake, call, startDev } = await serve(sessionEnv);
    await call('auth.setApiKey', { key: 'sk-ant-threadgardens-own' });
    await startDev();
    expect(fake.last().spawned.o.cwd).toBe(chat);
    const env = fake.last().spawned.o.env as Record<string, string>;
    expect(env.PATH).toBe('/usr/bin');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('sk-ant-');

    // Read at each start: a later change is there for the next run.
    sessionEnv.TG_LATER = 'yes';
    fake.last().exit(0);
    await startDev();
    expect((fake.last().spawned.o.env as Record<string, string>).TG_LATER).toBe('yes');
  });

  it('shutdown ends a running process, recorded as stopped by restart', async () => {
    const { s, startDev } = await serve();
    const run = await startDev();
    await s.close();
    svc = undefined;
    const raw = new DatabaseSync(path.join(base, 'data', 'threadgarden.db'));
    const after = new ProcessStore(raw, 'linux').runs();
    raw.close();
    expect(after).toMatchObject([{ runId: run.runId, state: 'ended', endReason: 'restart' }]);
  });
});
