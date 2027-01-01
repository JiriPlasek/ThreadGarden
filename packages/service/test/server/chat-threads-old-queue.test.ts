import type { ChatSummary, Result } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { callThreadTool } from '../../src/chat/thread-tools.js';
import { hasGit } from '../vcs/helpers.js';
import {
  items,
  ok,
  propose,
  running,
  runs,
  threadsOf,
  tools,
  useThreadService,
} from './chat-threads-setup.js';

describe.skipIf(!hasGit)('old queue entries in a busy coordinator', () => {
  useThreadService();

  it('lets the coordinator and owner archive three stopped entries without touching their replacements', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 5 });
    const titles = ['One', 'Two', 'Three', 'Four', 'Five', 'Music', 'Sound', 'Enemies'];
    const { c, ids } = await running(...titles);
    const stale = ids.slice(5);
    for (const sessionId of stale) await ok('chatThreads.stop', { sessionId });
    await ok('chat.send', { sessionId: c, text: 'Try the three again.' });
    const all = await propose(c, items(...titles.slice(5)));
    const visible = async () => {
      const { items: chats } = await ok<{ items: ChatSummary[] }>('sessions.summaries', {
        sessionIds: [c],
      });
      return chats[0]!.threads!;
    };
    expect(await visible()).toHaveLength(11);
    const result = await callThreadTool(tools(c), 'archive_thread', { id: stale[0] });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    const moved = await ok<Result<'chat.setBucket'>>('chat.setBucket', {
      sessionIds: stale.slice(1),
      bucket: 'archived',
      stoppedThreadsOnly: true,
    });
    expect(moved).toEqual({ updated: 2, skipped: [] });
    const remaining = await visible();
    expect(remaining.map((t) => t.sessionId)).toEqual([
      ...ids.slice(0, 5),
      ...all.slice(8).map((t) => t.sessionId),
    ]);
    expect(remaining.filter((t) => t.state === 'working')).toHaveLength(5);
    expect(remaining.filter((t) => t.state === 'queued')).toHaveLength(3);
    expect(
      threadsOf(c)
        .filter((t) => t.archived)
        .map((t) => t.sessionId),
    ).toEqual(stale);
    expect(all.slice(5).some((t) => runs(t.sessionId))).toBe(false);
  }, 30000);
});
