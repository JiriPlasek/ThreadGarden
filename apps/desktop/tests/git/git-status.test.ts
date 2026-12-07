import { GIT_ERRORS, type ChatItem } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_POLL_MS,
  GIT_SETTLE_MS,
  GIT_UNSUPPORTED,
  GitStatuses,
  chatRelative,
  gitStatusFor,
  isInsideChat,
  markVisible,
  wireGit,
  type GitDeps,
} from '../../src/lib/git/git-status.svelte';
import { GitStub, everyState } from './stub';

const M = 'wobble-id';
const KEY = `${M}/s1`;

const setup = (o: { stub?: GitStub; supports?: GitDeps['supports']; connected?: boolean } = {}) => {
  const stub = o.stub ?? everyState();
  const g = new GitStatuses();
  g.init({
    apiFor: () => (o.connected === false ? null : stub.api),
    supports: o.supports ?? (() => true),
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
    const hide = g.markVisible(KEY);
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
    hide();
  });

  it('polls every 10 s only while a panel shows it', async () => {
    const { g, asked } = setup();
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(0);
    const hide = g.markVisible(KEY);
    await settle();
    expect(asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(2);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(3);
    hide();
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(3);
  });

  it('skips a poll while a request runs', async () => {
    const { g, stub, asked } = setup();
    const release = stub.hold('git.status');
    const hide = g.markVisible(KEY);
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 3);
    expect(asked()).toBe(1);
    release();
    await settle();
    expect(asked()).toBe(1);
    hide();
  });

  it('keeps polling while either panel shows it; closing one twice counts once', async () => {
    const { g, asked } = setup();
    const gitPanel = g.markVisible(KEY);
    const filesPanel = g.markVisible(KEY);
    await settle();
    expect(asked()).toBe(1);
    gitPanel();
    gitPanel();
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS);
    expect(asked()).toBe(2);
    filesPanel();
    await vi.advanceTimersByTimeAsync(GIT_POLL_MS * 2);
    expect(asked()).toBe(2);
  });

  it('tells inside the chat folder from elsewhere in the repository', async () => {
    const { store } = setup();
    // Before any status: everything counts as inside.
    expect(store.insideChat('packages/b/y.ts')).toBe(true);
    await store.refresh();
    expect(store.insideChat('packages/a/x.ts')).toBe(true);
    // The folder itself is not inside: nothing acts on it.
    expect(store.insideChat('packages/a')).toBe(false);
    expect(store.insideChat('packages/b/y.ts')).toBe(false);
    expect(store.insideChat('packages/ab/y.ts')).toBe(false);
    expect(store.chatPath('packages/a/src/x.ts')).toBe('src/x.ts');
    expect(store.chatPath('packages/a')).toBe('');
    expect(store.chatPath('packages/b/y.ts')).toBeNull();
  });

  it('normalises both sides, and never lets a .. in', () => {
    expect(isInsideChat('packages/a/', 'packages/a/x.ts')).toBe(true);
    expect(isInsideChat('/packages/a', 'packages\\a\\x.ts')).toBe(true);
    expect(isInsideChat('packages/./a', 'packages/a//x.ts')).toBe(true);
    expect(isInsideChat('packages/a', 'packages/a/../b/y.ts')).toBe(false);
    expect(isInsideChat('packages/a/..', 'packages/b/y.ts')).toBe(false);
    expect(isInsideChat('.', 'x.ts')).toBe(true);
    expect(isInsideChat('', '')).toBe(false);
    expect(chatRelative('packages/a/', 'packages\\a\\x.ts')).toBe('x.ts');
    expect(chatRelative('', 'x/y.ts')).toBe('x/y.ts');
    expect(chatRelative('x', 'x')).toBe('');
    expect(chatRelative('x', 'x/../y')).toBeNull();
  });

  it('a chat at the top of the repository has everything inside', async () => {
    const { store } = setup({ stub: new GitStub({ files: { 'a.ts': 'a\n' } }) });
    await store.refresh();
    expect(store.status?.chatPrefix).toBe('');
    expect(store.insideChat('packages/b/y.ts')).toBe(true);
  });

  it('asks nothing of a machine without git, and says to update it', async () => {
    const { store, asked } = setup({ supports: () => false });
    await store.refresh();
    expect(asked()).toBe(0);
    expect(store.error).toBe('Update Threadgarden on wobble for Git.');
    expect(store.errorCode).toBe(GIT_UNSUPPORTED);
    expect(store.status).toBeNull();
    expect(store.loading).toBe(false);
  });

  it('waits, without an error, while the machine has not said what it can do', async () => {
    let known: boolean | undefined = undefined;
    const { g, stub, store, asked } = setup({ supports: () => known });
    const hide = g.markVisible(KEY);
    await settle();
    expect(asked()).toBe(0);
    expect(store.loading).toBe(true);
    expect(store.error).toBeNull();
    // Its hello arrives: the machine connecting asks again.
    known = true;
    stub.reopen();
    await settle();
    expect(asked()).toBe(1);
    expect(store.loading).toBe(false);
    expect(store.status).not.toBeNull();
    hide();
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

  it('counts every git.changed in generation, shown or not', async () => {
    const { g, store, stub, asked } = setup();
    expect(store.generation).toBe(0);
    stub.changed();
    stub.changed();
    await settle();
    expect(store.generation).toBe(2);
    expect(asked()).toBe(0);
    stub.emit('git.changed', { sessionId: 's2' });
    expect(store.generation).toBe(2);
    // Its own writes count too (the service sends git.changed after them).
    await stub.client().stage({ paths: ['packages/a/modified.ts'] });
    expect(store.generation).toBe(3);
    g.markVisible(KEY)();
  });
});

describe('what asks for the status again', () => {
  const shown = async () => {
    const s = setup();
    const hide = s.g.markVisible(KEY);
    await settle();
    return { ...s, hide };
  };

  it('git.changed, at once', async () => {
    const { hide, stub, asked } = await shown();
    stub.changed();
    await settle();
    expect(asked()).toBe(2);
    // Another chat's change is not this one's.
    stub.emit('git.changed', { sessionId: 's2' });
    await settle();
    expect(asked()).toBe(2);
    hide();
  });

  it('files.changed, once the notices settle', async () => {
    const { hide, stub, asked } = await shown();
    for (let i = 0; i < 3; i++) {
      stub.emit('files.changed', { sessionId: 's1', path: `a${i}.ts`, version: 'v' });
      await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS / 3);
    }
    expect(asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS);
    expect(asked()).toBe(2);
    hide();
  });

  it('a tool call that can write ending, not one that reads or still runs', async () => {
    const { hide, stub, asked } = await shown();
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
    hide();
  });

  it('a turn ending', async () => {
    const { hide, stub, asked } = await shown();
    stub.emit('chat.status', { sessionId: 's1', seq: 1, status: 'working' });
    await settle();
    expect(asked()).toBe(1);
    stub.emit('chat.status', { sessionId: 's1', seq: 2, status: 'idle' });
    await settle();
    expect(asked()).toBe(2);
    stub.emit('chat.status', { sessionId: 's1', seq: 3, status: 'idle' });
    await settle();
    expect(asked()).toBe(2);
    hide();
  });

  it('the window getting the focus, and the machine connecting again', async () => {
    const { g, hide, stub, asked } = await shown();
    g.focused();
    await settle();
    expect(asked()).toBe(2);
    stub.reopen();
    await settle();
    expect(asked()).toBe(3);
    hide();
  });

  it('nothing while no panel shows it; opening one asks', async () => {
    const { g, stub, asked } = setup();
    stub.changed();
    stub.emit('files.changed', { sessionId: 's1', path: 'a.ts', version: 'v' });
    stub.emit('chat.items', { sessionId: 's1', seq: 1, items: [tool('Edit', 'ok')] });
    g.focused();
    await vi.advanceTimersByTimeAsync(GIT_SETTLE_MS * 2);
    expect(asked()).toBe(0);
    const hide = g.markVisible(KEY);
    await settle();
    expect(asked()).toBe(1);
    hide();
  });
});

describe('the shared stores', () => {
  it('one store per chat, for the panel and the tree alike', () => {
    expect(gitStatusFor(KEY)).toBe(gitStatusFor(KEY));
    expect(gitStatusFor(`${M}/s2`)).not.toBe(gitStatusFor(KEY));
    // Not wired: no machine to ask, nothing thrown.
    markVisible(`${M}/s3`)();
  });

  it('only by chat key', () => {
    expect(() => gitStatusFor('s1')).toThrow(/chat key/);
    expect(() => gitStatusFor('wobble-id/')).toThrow(/chat key/);
    expect(() => markVisible('/s1')).toThrow(/chat key/);
  });

  it("drops a closed chat's store once no panel shows it", () => {
    const { g } = setup();
    const open = g.of(KEY);
    const closed = g.of(`${M}/s2`);
    const shownClosed = g.of(`${M}/s3`);
    const hide = g.markVisible(`${M}/s3`);
    g.keep([KEY]);
    expect(g.find(KEY)).toBe(open);
    expect(g.find(`${M}/s2`)).toBeUndefined();
    expect(g.of(`${M}/s2`)).not.toBe(closed);
    g.keep([KEY]);
    // Still shown: kept until its panel closes.
    expect(g.find(`${M}/s3`)).toBe(shownClosed);
    hide();
    expect(g.find(`${M}/s3`)).toBeUndefined();
  });

  it('wireGit asks the chat machine, by its capability, keeps the open tabs, hears the focus', async () => {
    const stub = everyState();
    const listeners: (() => void)[] = [];
    const tabListeners: (() => void)[] = [];
    const tabs = {
      restored: true,
      open: [KEY],
      subscribe: (cb: () => void) => (tabListeners.push(cb), () => {}),
    };
    const g = new GitStatuses();
    const machineList: Record<string, unknown> = {
      [M]: { id: M, local: true, status: 'on', info: { name: 'wobble', capabilities: ['git'] } },
      old: { id: 'old', local: false, status: 'on', info: { name: 'old', capabilities: [] } },
      early: { id: 'early', local: true, status: 'on', info: null },
    };
    wireGit(g, {
      scopes: { get: (id: string) => (id === M ? { api: stub.api } : undefined) } as never,
      machines: {
        get: (id: string) => machineList[id] as never,
        onAdded: () => () => {},
      } as never,
      tabs: tabs as never,
      window: { addEventListener: (_: string, cb: () => void) => listeners.push(cb) } as never,
    });
    const hide = g.markVisible(KEY);
    await settle();
    expect(stub.calls('git.status')).toHaveLength(1);
    for (const l of listeners) l();
    await settle();
    expect(stub.calls('git.status')).toHaveLength(2);
    hide();
    // Another machine, without git: says so.
    const other = g.of('old/s1');
    await other.refresh();
    expect(other.errorCode).toBe(GIT_UNSUPPORTED);
    // One not heard from yet: waits.
    const early = g.of('early/s1');
    await early.refresh();
    expect(early.loading).toBe(true);
    expect(early.errorCode).toBeNull();
    // The tabs changed: closed chats' stores go.
    for (const l of tabListeners) l();
    expect(g.find('old/s1')).toBeUndefined();
    expect(g.find(KEY)).toBeDefined();
  });
});
