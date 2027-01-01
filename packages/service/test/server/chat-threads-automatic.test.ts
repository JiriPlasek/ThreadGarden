import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatHeaderInfo, ChatItem } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { callThreadTool } from '../../src/chat/thread-tools.js';
import { eventually } from '../e2e/ws-client.js';
import { commitFiles, hasGit, put } from '../vcs/helpers.js';
import {
  CODEX,
  call,
  coordinatorChat,
  items,
  keep,
  ok,
  processOf,
  repo,
  runs,
  threadsOf,
  tools,
  useThreadService,
} from './chat-threads-setup.js';

describe.skipIf(!hasGit)('automatic coordinator threads', () => {
  useThreadService();

  const open = (sessionId: string) =>
    ok<{ header: ChatHeaderInfo; items: ChatItem[] }>('chat.open', { sessionId, tail: 50 });
  const revision = async (id: string) => (await open(id)).header.threadStart!.revision;
  const enable = async (sessionId: string, enabled = true) =>
    ok('chatThreads.setAutoStart', { sessionId, enabled, revision: await revision(sessionId) });
  const plan = (id: string) =>
    callThreadTool(tools(id), 'propose_threads', { threads: items('Check parser') });
  const pending = async (id: string) =>
    (await open(id)).items.find(
      (item) => item.kind === 'permissionRequest' && item.state === 'pending',
    );
  const decline = async (id: string) => {
    const item = await eventually(() => pending(id));
    if (item?.kind !== 'permissionRequest') throw new Error('Missing plan');
    await ok('chat.respond', { sessionId: id, requestId: item.requestId, decision: 'deny' });
  };

  it.each([undefined, CODEX])(
    'lets only the opted-in live chat delegate without a card (%s)',
    async (id) => {
      commitFiles(repo, { '.gitignore': '*.env\n', '.worktreeinclude': '*.env\n' });
      put(repo, 'private.env', 'local');
      const c = await coordinatorChat(id);
      const other = await coordinatorChat();
      expect((await open(c)).header.threadStart?.mode).toBe('ask');
      await enable(c);
      expect((await open(c)).header.threadStart?.mode).toBe('auto');
      expect((await callThreadTool(tools(c), 'list_threads', {})).content[0]?.text).toContain(
        'Automatic threads are on',
      );
      expect((await callThreadTool(tools(other), 'list_threads', {})).content[0]?.text).toContain(
        'Automatic threads are off',
      );
      expect((await plan(c)).isError).toBeUndefined();
      expect(await pending(c)).toBeUndefined();
      const child = threadsOf(c)[0]!.sessionId;
      await eventually(() => runs(child));
      const { options } = processOf(child);
      expect(options.permissionMode).toBe('auto');
      expect(options.effort).toBeUndefined();
      expect(existsSync(join(options.cwd, 'private.env'))).toBe(false);
      expect(
        (
          await call('chatThreads.setAutoStart', {
            sessionId: child,
            enabled: true,
            revision: await revision(c),
          })
        ).error?.code,
      ).toBe('INVALID_PARAMS');
      const needsApproval = plan(other);
      await decline(other);
      expect((await needsApproval).isError).toBe(true);
      await enable(c, false);
      const again = plan(c);
      await decline(c);
      expect((await again).isError).toBe(true);
      expect(threadsOf(c)).toHaveLength(1);
    },
  );

  it('rejects a delayed confirmation after a revoke or a restart under the same id', async () => {
    const sessionId = await coordinatorChat();
    const stale = async (old: string) => {
      const request = { sessionId, enabled: true, revision: old };
      expect((await call('chatThreads.setAutoStart', request)).error?.message).toContain(
        'Thread permissions changed',
      );
      expect((await open(sessionId)).header.threadStart?.mode).toBe('ask');
    };
    const before = await revision(sessionId);
    await enable(sessionId);
    await enable(sessionId, false);
    await stale(before);
    const previous = await revision(sessionId);
    keep(sessionId);
    await ok('chat.end', { sessionId });
    await ok('chat.wake', { sessionId });
    await stale(previous);
  });

  it('does not silently approve an existing card and clears grants when Threads is disabled', async () => {
    const c = await coordinatorChat();
    const original = plan(c);
    await eventually(() => pending(c));
    await enable(c);
    await decline(c);
    expect((await original).isError).toBe(true);
    await ok('settings.set', { chatThreads: false });
    expect((await open(c)).header.threadStart?.mode).toBe('off');
    expect(
      (
        await call('chatThreads.setAutoStart', {
          sessionId: c,
          enabled: true,
          revision: await revision(c),
        })
      ).error?.code,
    ).toBe('INVALID_PARAMS');
    await ok('settings.set', { chatThreads: true });
    expect((await open(c)).header.threadStart?.mode).toBe('ask');
    expect(threadsOf(c)).toHaveLength(0);
  });

  it('starts on the selected effort, and refuses stale effort choices if the default model changes', async () => {
    const c = await coordinatorChat();
    const model = { value: 'default', displayName: 'Claude', description: '' };
    processOf(c).models = [{ ...model, supportedEffortLevels: ['high', 'low', 'high', 'invalid'] }];
    expect(await ok('chatThreads.effortLevels', { sessionId: c })).toEqual({
      claude: ['high', 'low'],
      codex: [],
    });
    await ok('chatThreads.setAutoStart', {
      sessionId: c,
      revision: await revision(c),
      enabled: true,
      efforts: { claude: 'high' },
    });
    expect((await plan(c)).isError).toBeUndefined();
    const child = threadsOf(c)[0]!.sessionId;
    await eventually(() => runs(child));
    expect(processOf(child).options.effort).toBe('high');
    processOf(c).models = [{ ...model, supportedEffortLevels: ['low'] }];
    const stale = await plan(c);
    expect(stale.isError).toBe(true);
    expect(stale.content[0]?.text).toContain('chosen effort for Claude is unavailable');
    expect(threadsOf(c)).toHaveLength(1);
    expect(await pending(c)).toBeUndefined();
  });

  it('uses the requested effort before the automatic default, rejecting unsupported levels without falling back', async () => {
    const c = await coordinatorChat();
    processOf(c).models = [
      {
        value: 'default',
        displayName: 'Claude',
        description: '',
        supportedEffortLevels: ['low', 'high'],
      },
    ];
    await ok('chatThreads.setAutoStart', {
      sessionId: c,
      revision: await revision(c),
      enabled: true,
      efforts: { claude: 'low' },
    });
    const listing = await callThreadTool(tools(c), 'list_threads', {});
    expect(listing.content[0]?.text).toContain('Claude effort: low, high. Automatic default: low.');
    const propose = (effort: string) =>
      callThreadTool(tools(c), 'propose_threads', {
        threads: [{ ...items('Parser')[0], effort }, ...items('Docs')],
      });
    const invalid = await propose('max');
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain('low, high');
    expect(threadsOf(c)).toEqual([]);
    expect((await propose('high')).isError).toBeUndefined();
    expect(await pending(c)).toBeUndefined();
    const children = threadsOf(c);
    expect(children).toMatchObject([{ effort: 'high' }, { effort: 'low' }]);
    await eventually(() => children.every((t) => runs(t.sessionId)));
    expect(children.map((t) => processOf(t.sessionId).options)).toMatchObject([
      { effort: 'high', permissionMode: 'auto' },
      { effort: 'low', permissionMode: 'auto' },
    ]);
  });

  it('does not use a revoked permission while the proposal was being assembled', async () => {
    const c = await coordinatorChat();
    await enable(c);
    const session = processOf(c);
    let release!: () => void;
    const lookup = new Promise<typeof session.models>((resolve) => {
      release = () => resolve([]);
    });
    let started = false;
    session.supportedModels = () => {
      started = true;
      return lookup;
    };
    const result = plan(c);
    await eventually(() => started);
    await enable(c, false);
    release();
    await decline(c);
    expect((await result).isError).toBe(true);
    expect(threadsOf(c)).toEqual([]);
  });

  it('does not grant non-live chats or bypass validation for automatic plans', async () => {
    const c = await coordinatorChat();
    await enable(c);
    const forged = await callThreadTool(tools(c), 'propose_threads', {
      threads: [{ ...items('Task')[0], effort: 'high', permissionMode: 'bypassPermissions' }],
    });
    expect(forged.isError).toBe(true);
    expect(forged.content[0]?.text).toContain('permissionMode');
    expect(threadsOf(c)).toHaveLength(0);
    const old = await revision(c);
    await ok('chat.end', { sessionId: c });
    expect(
      (await call('chatThreads.setAutoStart', { sessionId: c, enabled: true, revision: old })).error
        ?.code,
    ).toBe('NOT_LIVE');
  });
});
