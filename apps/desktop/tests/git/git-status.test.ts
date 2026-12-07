import { GIT_ERRORS, type ChatItem } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_POLL_MS,
  GIT_SETTLE_MS,
  GIT_UNSUPPORTED,
  GitStatuses,
  chatRelative,
  gitStatusFor,
  markVisible,
  wireGit,
} from '../../src/lib/git/git-status.svelte';
import { GitStub, everyState } from './stub';

const M = 'wobble-id';
const KEY = `${M}/s1`;

const setup = (o: { stub?: GitStub; supports?: boolean; connected?: boolean } = {}) => {
  const stub = o.stub ?? everyState();
  const g = new GitStatuses();
  g.init({
    apiFor: () => (o.connected === false ? null : stub.api),
    supports: () => o.supports ?? true,
    machineName: () => 'wobble',
  });
  const store = g.of(KEY);
  const asked = (): number => stub.calls('git.status').length;
  return { stub, g, store, asked };
};

/** Lets the requests and their answers run. */
const settle = () => vi.advanceTimersByTimeAsync(0);

const tool = (name: string, status: 'running' | 'ok' | 'error'): ChatItem => ({
  kind: 'toolCall',
  id: `i-${name}`,
  toolUseId: `t-${name}`,
  name,
  input: {},
  status,
  parentToolUseId: null,
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the git status store', () => {
  it('asks git.status for the chat and keeps the answer', async () => {
    const { store, stub } = setup();
    const done = store.refresh();
    expect(store.loading).toBe(true);
    await done;
    expect(store.loading).toBe(false);
    expect(stub.calls('git.status')).toEqual([{ sessionId: 's1' }]);
    expect(store.status?.branch).toBe('main');
    expect(store.status?.chatPrefix).toBe('packages/a');
    expect(store.error).toBeNull();
  });

  it('runs one request at a time: three refreshes during one make one more', async () => {
    const { store, stub, asked } = setup();
    const release = stub.hold('git.status');
    const first = store.refresh();
    await settle();
    expect(asked()).toBe(1);
    void store.refresh();
    void store.refresh();
    const last = store.refresh();
    release();
    await Promise.all([first, last]);
    expect(asked()).toBe(2);
  });

  it('coalesces the triggers too: git.changed, a write tool ending and a turn ending', async () => {
    const { g, store, stub, asked } = setup();
    g.markVisible(KEY, true);
    await settle();
    const release = stub.hold('git.status');
    void store.refresh();
    await settle();
    const before = asked();
    stub.changed();
    stub.emit('chat.items', { sessionId: 's1', seq: 1, items: [tool('Edit', 'ok')] });
    stub.emit('chat.status', { sessionId: 's1', seq: 2, status: 'working' });
    stub.emit('chat.status', { sessionId: 's1', seq: 3, status: 'idle' });
    release();
    await settle();
    expect(asked()).toBe(before + 1);
    g.markVisible(KEY, false);
  });

  it('polls every 10 s only while a panel shows it', async () => {
    const { g, asked } = setup();
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(0);
    g.markVisible(KEY, true);
    await settle();
    expect(asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(2);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(3);
    g.markVisible(KEY, false);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(3);
  });

  it('skips a poll while a request runs', async () => {
    const { g, stub, asked } = setup();
    const release = stub.hold('git.status');
    g.markVisible(KEY, true);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(1);
    release();
    await settle();
    expect(asked()).toBe(1);
    g.markVisible(KEY, false);
  });

  it('keeps polling while either panel shows it (the Git panel and the Files panel)', async () => {
    const { g, asked } = setup();
    g.markVisible(KEY, true);
    g.markVisible(KEY, true);
    await settle();
    expect(asked()).toBe(1);
    g.markVisible(KEY, false);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(2);
    g.markVisible(KEY, false);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 2);
    expect(asked()).toBe(2);
  });

  it('tells inside the chat folder from elsewhere in the repository', async () => {
    const { store } = setup();
    // Before any status: everything counts as inside.
    expect(store.insideChat('packages/b/y.ts')).toBe(true);
    await store.refresh();
    expect(store.insideChat('packages/a/x.ts')).toBe(true);
    expect(store.insideChat('packages/a')).toBe(true);
    expect(store.insideChat('packages/b/y.ts')).toBe(false);
    expect(store.insideChat('packages/ab/y.ts')).toBe(false);
    expect(store.chatPath('packages/a/src/x.ts')).toBe('src/x.ts');
    expect(store.chatPath('packages/b/y.ts')).toBeNull();
  });

  it('a chat at the top of the repository has everything inside', async () => {
    const { store } = setup({ stub: new GitStub({ files: { 'a.ts': 'a\n' } }) });
    await store.refresh();
    expect(store.status?.chatPrefix).toBe('');
    expect(store.insideChat('packages/b/y.ts')).toBe(true);
    expect(chatRelative('', 'x/y.ts')).toBe('x/y.ts');
    expect(chatRelative('x', 'x')).toBe('');
  });

  it('asks nothing of a machine without git, and says to update it', async () => {
    const { store, asked } = setup({ supports: false });
    await store.refresh();
    expect(asked()).toBe(0);
    expect(store.error).toBe('Update Threadgarden on wobble for Git.');
    expect(store.errorCode).toBe(GIT_UNSUPPORTED);
    expect(store.status).toBeNull();
  });

  it('says when the folder is no repository', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const { store } = setup({ stub });
    await store.refresh();
    expect(store.status).not.toBeNull();
    stub.notARepo = true;
    await store.refresh();
    expect(store.status).toBeNull();
    expect(store.error).toBe('Not a git repository');
    expect(store.errorCode).toBe(GIT_ERRORS.notARepo);
  });

  it("keeps the last status when the machine isn't connected", async () => {
    const stub = everyState();
    const { store } = setup({ stub });
    await store.refresh();
    const { g } = setup({ stub, connected: false });
    const away = g.of(KEY);
    await away.refresh();
    expect(away.error).toBe("The chat's machine isn't connected.");
    expect(store.status).not.toBeNull();
  });

  it('a later answer clears the error', async () => {
    const { store, stub } = setup();
    stub.fail('git.status', GIT_ERRORS.locked, 'fatal: index.lock exists');
    await store.refresh();
    expect(store.errorCode).toBe(GIT_ERRORS.locked);
    await store.refresh();
    expect(store.error).toBeNull();
    expect(store.errorCode).toBeNull();
  });
});

describe('what asks for the status again', () => {
  const shown = async () => {
    const s = setup();
    s.g.markVisible(KEY, true);
    await settle();
    return s;
  };

  it('git.changed, at once', async () => {
    const { g, stub, asked } = await shown();
    stub.changed();
    await settle();
    expect(asked()).toBe(2);
    // Another chat's change is not this one's.
    stub.emit('git.changed', { sessionId: 's2' });
    await settle();
    expect(asked()).toBe(2);
    g.markVisible(KEY, false);
  });

  it('files.changed, once the notices settle', async () => {
    const { g, stub, asked } = await shown();
    for (let i = 0; i < 3; i++) {
      stub.emit('files.changed', { sessionId: 's1', path: `a${i}.ts`, version: 'v' });
      await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS / 3);
    }
    expect(asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS);
    expect(asked()).toBe(2);
    g.markVisible(KEY, false);
  });

  it('a tool call that can write ending, not one that reads or still runs', async () => {
    const { g, stub, asked } = await shown();
    const items = (i: ChatItem) => stub.emit('chat.items', { sessionId: 's1', seq: 1, items: [i] });
    items(tool('Read', 'ok'));
    items(tool('Edit', 'running'));
    await settle();
    expect(asked()).toBe(1);
    for (const name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'CodexPatch']) {
      items(tool(name, name === 'Bash' ? 'error' : 'ok'));
      await settle();
    }
    expect(asked()).toBe(7);
    g.markVisible(KEY, false);
  });

  it('a turn ending', async () => {
    const { g, stub, asked } = await shown();
    stub.emit('chat.status', { sessionId: 's1', seq: 1, status: 'working' });
    await settle();
    expect(asked()).toBe(1);
    stub.emit('chat.status', { sessionId: 's1', seq: 2, status: 'idle' });
    await settle();
    expect(asked()).toBe(2);
    stub.emit('chat.status', { sessionId: 's1', seq: 3, status: 'idle' });
    await settle();
    expect(asked()).toBe(2);
    g.markVisible(KEY, false);
  });

  it('the window getting the focus, and the machine connecting again', async () => {
    const { g, stub, asked } = await shown();
    g.focused();
    await settle();
    expect(asked()).toBe(2);
    stub.reopen();
    await settle();
    expect(asked()).toBe(3);
    g.markVisible(KEY, false);
  });

  it('nothing while no panel shows it; opening one asks', async () => {
    const { g, stub, asked } = setup();
    stub.changed();
    stub.emit('files.changed', { sessionId: 's1', path: 'a.ts', version: 'v' });
    stub.emit('chat.items', { sessionId: 's1', seq: 1, items: [tool('Edit', 'ok')] });
    g.focused();
    await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS * 2);
    expect(asked()).toBe(0);
    g.markVisible(KEY, true);
    await settle();
    expect(asked()).toBe(1);
    g.markVisible(KEY, false);
  });
});

describe('the shared stores', () => {
  it('one store per chat, for the panel and the tree alike', () => {
    expect(gitStatusFor(KEY)).toBe(gitStatusFor(KEY));
    expect(gitStatusFor(`${M}/s2`)).not.toBe(gitStatusFor(KEY));
    // Not wired: no machine to ask, nothing thrown.
    markVisible(`${M}/s3`, true);
    markVisible(`${M}/s3`, false);
  });

  it('wireGit asks the chat machine, by its capability, and hears the window focus', async () => {
    const stub = everyState();
    const listeners: (() => void)[] = [];
    const g = new GitStatuses();
    const added: ((m: { id: string }) => void)[] = [];
    wireGit(g, {
      scopes: { get: (id: string) => (id === M ? { api: stub.api } : undefined) } as never,
      machines: {
        get: (id: string) =>
          id === M
            ? ({
                id,
                local: true,
                status: 'on',
                info: { name: 'wobble', capabilities: ['git'] },
              } as never)
            : undefined,
        onAdded: (cb: (m: { id: string }) => void) => {
          added.push(cb);
          return () => {};
        },
      } as never,
      window: { addEventListener: (_: string, cb: () => void) => listeners.push(cb) } as never,
    });
    g.markVisible(KEY, true);
    await settle();
    expect(stub.calls('git.status')).toHaveLength(1);
    for (const l of listeners) l();
    await settle();
    expect(stub.calls('git.status')).toHaveLength(2);
    g.markVisible(KEY, false);
    // Another machine, without git: says so.
    const other = g.of('other/s1');
    await other.refresh();
    expect(other.errorCode).toBe(GIT_UNSUPPORTED);
  });
});
