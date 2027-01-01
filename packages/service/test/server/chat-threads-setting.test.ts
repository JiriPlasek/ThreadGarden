/** Which chats have the thread tools as the setting is turned on and off. */
import type { ChatHeaderInfo } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { callThreadTool, THREADS_OFF } from '../../src/chat/thread-tools.js';
import { settle } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { hasGit, put } from '../vcs/helpers.js';
import {
  CODEX,
  adapter,
  answer,
  call,
  coordinatorChat,
  items,
  keep,
  ok,
  processOf,
  reportsTo,
  running,
  stateOf,
  textsTo,
  tools,
  useThreadService,
} from './chat-threads-setup.js';

describe.skipIf(!hasGit)('the Threads setting (service)', () => {
  useThreadService();

  const set = (chatThreads: boolean) => ok('settings.set', { chatThreads });
  const offered = (id: string) => tools(id).threads?.offered();
  const chat = async (id?: string) => {
    const c = await coordinatorChat(id);
    answer(c);
    await settle();
    keep(c);
    return c;
  };

  it('offers a chat the tools only while it is on', async () => {
    await set(false);
    const off = await chat();
    expect(offered(off)).toBe(false);
    await set(true);
    expect(offered(await chat())).toBe(true);
  });

  it('restarts a chat at rest when it is turned on, so that it has the tools', async () => {
    await set(false);
    const c = await chat();
    const before = processOf(c);
    await set(true);
    expect(before.closed).toBe(true);
    expect(processOf(c)).not.toBe(before);
    expect(processOf(c).options.resume).toBe(c);
    expect(offered(c)).toBe(true);
  });

  it('restarts a working chat only after its turn', async () => {
    await set(false);
    const c = await coordinatorChat();
    keep(c);
    const before = processOf(c);
    await set(true);
    expect(before.closed).toBe(false);
    answer(c);
    await eventually(() => before.closed);
    expect(processOf(c)).not.toBe(before);
  });

  it('restarts no chat that has them, no Codex chat and no thread', async () => {
    const { ids } = await running('Parser');
    await chat();
    await chat(CODEX);
    answer(ids[0]!);
    await settle();
    const processes = adapter.started.length;
    await set(true);
    await set(false);
    await set(true);
    await ok('settings.set', { chatThreadsAtOnce: 2 });
    await settle();
    expect(adapter.started).toHaveLength(processes);
    expect(adapter.started.filter((p) => p.closed)).toEqual([]);
  });

  it.each([true, false])(
    'enables automatic starts only for Codex chats created with thread tools (has tools: %s)',
    async (hasThreadTools) => {
      await set(false);
      const start = adapter.start.bind(adapter);
      vi.spyOn(adapter, 'start').mockImplementation((o) =>
        Object.assign(start(o), { hasThreadTools }),
      );
      const sessionId = await chat(CODEX);
      const state = async () =>
        (await ok<{ header: ChatHeaderInfo }>('chat.open', { sessionId, tail: 1 })).header
          .threadStart;
      const mode = async () => (await state())?.mode;
      expect(await mode()).toBe(hasThreadTools ? 'off' : undefined);
      await set(true);
      expect(await mode()).toBe(hasThreadTools ? 'ask' : undefined);
      const revision = (await state())?.revision ?? 'absent';
      const result = await call('chatThreads.setAutoStart', { sessionId, enabled: true, revision });
      expect(result.error?.code).toBe(hasThreadTools ? undefined : 'INVALID_PARAMS');
      expect(await mode()).toBe(hasThreadTools ? 'auto' : undefined);
      await set(false);
      await set(true);
      expect(await mode()).toBe(hasThreadTools ? 'ask' : undefined);
    },
  );

  it('lets a coordinator go on with the threads it has after it is turned off', async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    await set(false);
    expect(offered(c)).toBe(true);
    const use = (name: string, args: unknown) => callThreadTool(tools(c), name, args);
    expect((await use('list_threads', {})).isError).toBeUndefined();
    expect((await use('read_thread', { id })).isError).toBeUndefined();
    expect((await use('message_thread', { id, text: 'Also the docs' })).isError).toBeUndefined();
    expect(textsTo(id).at(-1)).toBe('Also the docs');
    expect((await use('stop_thread', { id })).isError).toBeUndefined();
    expect(stateOf(c, id)).toBe('stopped');
    put(processOf(id).options.cwd, 'b.txt', 'b\n');
    await settle();
    answer(id);
    await settle();
    expect(await use('commit_thread', { id, message: 'B' })).toMatchObject({
      content: [{ text: "Committed on the thread's branch." }],
    });
    // Nothing new, though.
    expect(await use('propose_threads', { threads: items('Docs') })).toMatchObject({
      isError: true,
      content: [{ text: THREADS_OFF }],
    });
    expect(reportsTo(c)).toEqual([]);
  });

  it('refuses every tool in a chat without threads while it is off', async () => {
    const c = await chat();
    await set(false);
    expect(await callThreadTool(tools(c), 'list_threads', {})).toMatchObject({
      isError: true,
      content: [{ text: THREADS_OFF }],
    });
  });
});
