/** What a Codex chat leaves behind when it is stopped or ended: its commands, and its old process. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_TIMING, CodexAdapter, type CodexSession } from '../../src/sdk/codex-adapter.js';
import type { CodexConnection, ConnectCodex } from '../../src/sdk/codex-client.js';

type Rec = Record<string, unknown>;
const ID = 'codex-44444444-4444-4444-8444-444444444444';
const OTHER = 'codex-55555555-5555-4555-8555-555555555555';
const NATIVE = '11111111-1111-4111-8111-111111111111';

let dir: string;
let codex: CodexAdapter;
let processes: {
  calls: { method: string; params: Rec }[];
  closed: boolean;
  /** The process is gone. */
  exit: () => void;
  event(method: string, params: Rec): void;
}[];
/** What Codex lists as running. */
let terminals: Rec[];
/** Answers in place of the usual ones. */
let answers: Record<string, () => Promise<Rec> | Rec>;
const open: CodexSession[] = [];
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-codex-leaving-'));
  processes = [];
  terminals = [];
  answers = {};
  const connect: ConnectCodex = (_env, onMessage) => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => (exit = resolve));
    const me: (typeof processes)[number] = {
      calls: [],
      closed: false,
      exit,
      event: (method, params) => onMessage({ method, params }),
    };
    processes.push(me);
    const client: CodexConnection = {
      request: async (method, params): Promise<Rec> => {
        me.calls.push({ method, params });
        const own = answers[method];
        if (own) return own();
        if (method === 'thread/start' || method === 'thread/resume')
          return { thread: { id: NATIVE }, model: 'test-model', sandbox: { type: 'readOnly' } };
        if (method === 'turn/start') return { turn: { id: 'turn-1' } };
        if (method === 'thread/backgroundTerminals/list') return { data: terminals };
        if (method === 'thread/backgroundTerminals/terminate')
          terminals = terminals.filter((t) => t.processId !== params.processId);
        return {};
      },
      notify: () => {},
      reply: () => {},
      reject: () => {},
      close: () => (me.closed = true),
      exited,
    };
    return client;
  };
  codex = new CodexAdapter(dir, connect);
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const start = (extra: { resume?: string; sessionId?: string; isThread?: true } = {}) => {
  const { isThread, ...ids } = extra;
  const session = codex.start({
    cwd: dir,
    env: {},
    claudePath: '',
    canUseTool: async () => ({ behavior: 'deny', message: '' }),
    threadgarden: { openTabs: () => [], ...(isThread ? { isThread } : {}) },
    ...(ids.resume ? { resume: ids.resume } : { sessionId: ids.sessionId ?? ID }),
  });
  open.push(session);
  return session;
};
const methods = (n: number) => processes[n]!.calls.map((c) => c.method);
const terminated = () =>
  processes
    .flatMap((p) => p.calls)
    .filter((c) => c.method === 'thread/backgroundTerminals/terminate')
    .map((c) => c.params.processId);
const command = (id: string, threadId?: string) =>
  processes[0]!.event('item/started', {
    ...(threadId ? { threadId } : {}),
    item: { id, type: 'commandExecution', command: `run ${id}` },
  });

/** A chat whose turn runs. */
const working = async (isThread?: true) => {
  const session = start(isThread ? { isThread } : {});
  session.send({ type: 'user', message: { role: 'user', content: 'Go' } } as never);
  await vi.waitFor(() => expect(methods(0)).toContain('turn/start'));
  processes[0]!.event('turn/started', { turn: { id: 'turn-1' } });
  return session;
};

/** What Codex leaves of a command on Linux: a process of its own, with the call in its environment. */
const leftover = (itemId: string, threadId = NATIVE) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env: { CODEX_THREAD_ID: threadId, CODEX_TOOL_CALL_ID: itemId },
    stdio: 'ignore',
    detached: true,
  });
  children.push(child);
  return child;
};
const gone = (child: ChildProcess) =>
  vi.waitFor(() => expect(child.signalCode).toBe('SIGKILL'), 5_000);
const onLinux = it.runIf(process.platform === 'linux');

describe('Stop in a Codex chat', () => {
  onLinux('ends what the sandbox left of the command, and nothing else', async () => {
    const session = await working(true);
    command('build');
    const build = leftover('build');
    const others = [leftover('server'), leftover('build', OTHER)];
    await session.interrupt();
    await gone(build);
    expect(others.map((o) => o.signalCode)).toEqual([null, null]);
  });

  it('ends the command a thread was running, not one from an earlier turn', async () => {
    const session = await working(true);
    command('build');
    terminals = [
      { itemId: 'server', processId: '1', command: 'dev' },
      { itemId: 'build', processId: '2', command: 'build' },
    ];
    await session.interrupt();
    expect(terminated()).toEqual(['2']);
  });

  it('ends it also when Codex says first that its turn is over', async () => {
    const session = await working(true);
    command('build');
    terminals = [{ itemId: 'build', processId: '2', command: 'build' }];
    answers['turn/interrupt'] = () => {
      processes[0]!.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
      return {};
    };
    await session.interrupt();
    expect(terminated()).toEqual(['2']);
  });

  const refusesOne = () => {
    let first = true;
    answers['thread/backgroundTerminals/terminate'] = () => {
      if (!first) return {};
      first = false;
      throw new Error('no such process');
    };
  };

  it('ends the other commands when Codex refuses one, and fails while that one runs', async () => {
    const session = await working(true);
    command('build');
    command('test');
    terminals = [
      { itemId: 'build', processId: '2', command: 'build' },
      { itemId: 'test', processId: '3', command: 'test' },
    ];
    refusesOne();
    await expect(session.interrupt()).rejects.toThrow('no such process');
    expect(terminated()).toEqual(['2', '3']);
    expect(methods(0)).toContain('turn/interrupt');
  });

  it('succeeds when the command ended by itself just before', async () => {
    const session = await working(true);
    command('build');
    terminals = [{ itemId: 'build', processId: '2', command: 'build' }];
    answers['thread/backgroundTerminals/terminate'] = () => {
      terminals = [];
      throw new Error('no such process');
    };
    await session.interrupt();
    expect(terminated()).toEqual(['2']);
  });

  it('leaves the command of a chat that is no thread to its owner', async () => {
    const session = await working();
    command('build');
    terminals = [{ itemId: 'build', processId: '2', command: 'build' }];
    await session.interrupt();
    expect(terminated()).toEqual([]);
    expect(methods(0)).toContain('turn/interrupt');
  });
});

describe('the end of a Codex chat', () => {
  onLinux("ends what the sandbox left of a thread's commands before its process goes", async () => {
    const session = start({ isThread: true });
    await session.supportedModels();
    const [one, two] = [leftover('build'), leftover('server')];
    const other = leftover('build', OTHER);
    session.close();
    await Promise.all([gone(one), gone(two)]);
    await vi.waitFor(() => expect(processes[0]!.closed).toBe(true));
    expect(other.signalCode).toBeNull();
  });

  onLinux('leaves the commands of any other chat', async () => {
    const session = start();
    await session.supportedModels();
    const child = leftover('build');
    session.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.signalCode).toBeNull();
  });

  it("ends what a thread left running before the thread's process goes", async () => {
    const session = start({ isThread: true });
    await session.supportedModels();
    let cleaned!: () => void;
    answers['thread/backgroundTerminals/clean'] = () =>
      new Promise((resolve) => (cleaned = () => resolve({})));
    session.close();
    expect(processes[0]!.calls.at(-1)).toEqual({
      method: 'thread/backgroundTerminals/clean',
      params: { threadId: NATIVE },
    });
    expect(processes[0]!.closed).toBe(false);
    cleaned();
    await vi.waitFor(() => expect(processes[0]!.closed).toBe(true));
  });

  it('does not wait for a Codex that gives no answer to that', async () => {
    const session = start({ isThread: true });
    await session.supportedModels();
    answers['thread/backgroundTerminals/clean'] = () => new Promise(() => {});
    vi.useFakeTimers();
    session.close();
    vi.advanceTimersByTime(CODEX_TIMING.cleanMs - 1);
    await Promise.resolve();
    expect(processes[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(processes[0]!.closed).toBe(true));
  });

  it('looks for no background work once it ended while it was being resumed', async () => {
    const first = start();
    await first.supportedModels();
    first.close();
    processes[0]!.exit();
    let resumed!: () => void;
    answers['thread/resume'] = () =>
      new Promise((resolve) => (resumed = () => resolve({ thread: { id: NATIVE } })));
    const session = start({ resume: ID, isThread: true });
    await vi.waitFor(() => expect(methods(1)).toContain('thread/resume'));
    session.close();
    resumed();
    await session.supportedModels().catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(methods(1)).not.toContain('thread/backgroundTerminals/list');
  });

  it('closes the process of any other chat at once', async () => {
    const session = start();
    await session.supportedModels();
    session.close();
    expect(processes[0]!.closed).toBe(true);
    expect(methods(0)).not.toContain('thread/backgroundTerminals/clean');
  });

  it('resumes the chat only once its old process is gone', async () => {
    const session = start();
    await session.supportedModels();
    session.close();
    start({ resume: ID });
    await vi.waitFor(() => expect(methods(1)).toContain('initialize'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(methods(1)).not.toContain('thread/resume');
    processes[0]!.exit();
    await vi.waitFor(() => expect(methods(1)).toContain('thread/resume'));
  });

  it('resumes it all the same after five seconds', async () => {
    const session = start();
    await session.supportedModels();
    session.close();
    vi.useFakeTimers();
    start({ resume: ID });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(methods(1)).not.toContain('thread/resume');
    await vi.advanceTimersByTimeAsync(1);
    expect(methods(1)).toContain('thread/resume');
  });

  it('holds up no other chat, and none whose process is gone', async () => {
    const session = start();
    await session.supportedModels();
    session.close();
    start({ sessionId: OTHER });
    await vi.waitFor(() => expect(methods(1)).toContain('thread/start'));
    processes[0]!.exit();
    await new Promise((resolve) => setImmediate(resolve));
    start({ resume: ID });
    await vi.waitFor(() => expect(methods(2)).toContain('thread/resume'));
  });
});
