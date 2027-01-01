import { expect } from '@playwright/test';
import type { ChatThread, Result, ThreadProposal } from '@threadgarden/protocol';
import { markAllSeen, serviceCall } from './helpers';

/** Real worktrees under the mock's private temp directory. The remote serves phone tests too. */
export const createThreadDemo = async (
  call: typeof serviceCall = serviceCall,
  text = 'Thread demo',
) => {
  const { path: cwd } = await call<{ path: string }>('mock.threadProject', {});
  const { chatThreads, chatThreadsAtOnce } = await call<{
    chatThreads: boolean;
    chatThreadsAtOnce: number;
  }>('settings.get', {});
  const sessionId = crypto.randomUUID();
  const list = async () =>
    (await call<{ items: ChatThread[] }>('chatThreads.list', { sessionId })).items;
  const pending = async () => {
    type Request = { kind: string; state: string; requestId: string; input: ThreadProposal };
    const { items } = await call<{ items: Request[] }>('chat.open', { sessionId, tail: 20 });
    const plan = items.find((r) => r.kind === 'permissionRequest' && r.state === 'pending');
    if (!plan) throw new Error('Expected a pending thread plan');
    return plan;
  };
  const restore = async () => {
    await call('mock.agentTeam', { enabled: false });
    await call('settings.set', { chatThreads, chatThreadsAtOnce });
  };
  try {
    await call('mock.agentTeam', { enabled: true });
    await call('settings.set', { chatThreads: true, chatThreadsAtOnce: 1 });
    await call('chat.create', { sessionId, cwd, text });
  } catch (error) {
    await restore();
    throw error;
  }
  const cleanup = async () => {
    try {
      await call('chatThreads.stopAll', { sessionId });
      await call('chat.end', { sessionId });
      // Stop can return while a child is still winding down. A successful RPC
      // with THREADS_RUNNING in skipped leaves the group in the next test's list.
      await expect
        .poll(async () => {
          const { skipped } = await call<Result<'chat.setBucket'>>('chat.setBucket', {
            sessionIds: [sessionId],
            bucket: 'archived',
          });
          return skipped;
        })
        .toEqual([]);
      await markAllSeen(call);
    } finally {
      await restore();
    }
  };
  return { sessionId, pending, list, cleanup };
};
