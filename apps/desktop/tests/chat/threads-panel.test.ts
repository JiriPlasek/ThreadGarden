import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { CHAT_THREADS_CAPABILITY, type ChatThread } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { renderChat, SID } from '../files/chat-harness';
import { summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { user } from './fixtures';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.setConfig({ testTimeout: 15_000 });

const capabilities = ['remote', CHAT_THREADS_CAPABILITY];
const ready: ChatThread = {
  sessionId: 'child',
  coordinatorId: SID,
  agent: 'claude',
  title: 'First task',
  state: 'ready',
  branch: 'threads/one',
  base: '1234567890',
  worktree: 'present',
  position: 0,
};
const queued: ChatThread = {
  ...ready,
  state: 'queued',
  title: 'Later',
  sessionId: 'queued',
  position: 1,
  worktree: 'removed',
  branch: '',
};
const files = [{ path: 'test.md', added: 1, removed: 0 }];
const start = async () => {
  const { app, server, workspace } = await renderChat({ capabilities });
  const mouse = userEvent.setup({ pointerEventsCheck: 0 });
  const items = [ready, queued];
  const lead = summary(SID, { threads: items });
  server.handlers['chatThreads.list'] = () => ({ items });
  server.handlers['sessions.summaries'] = () => ({
    items: [lead, summary('child', { title: 'Renamed task' })],
  });
  server.handlers['chatThreads.reviewed'] = () => ({});
  server.handlers['chatThreads.stopAll'] = () => ({});
  app.chats.get(SID)!.summary = lead;
  await mouse.click(await screen.findByRole('button', { name: 'Threads panel' }));
  const panel = within(await screen.findByRole('region', { name: 'Threads' }));
  await panel.findByText('Renamed task');
  return { mouse, server, panel, workspace, items };
};

describe('Threads in a desktop chat', () => {
  it('distinguishes queued tasks without a chat and confirms before stopping the group', async () => {
    const { mouse, server, panel, workspace } = await start();
    expect(workspace.panel).toBe('threads');
    expect(server.calls('chatThreads.list')[0]?.params).toEqual({ sessionId: SID });
    expect(panel.getByText('Ready for review · 1')).toBeTruthy();
    expect(panel.getByText('Queued · 1')).toBeTruthy();
    const row = within(panel.getByText('Later').closest('li')!);
    expect(row.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(row.getByRole('button', { name: 'Stop' })).toBeTruthy();
    const stop = panel.getByRole('button', { name: 'Stop all' });
    await mouse.click(stop);
    await mouse.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(server.calls('chatThreads.stopAll')).toHaveLength(0);
    await mouse.click(stop);
    const dialog = within(await screen.findByRole('alertdialog'));
    await mouse.click(dialog.getByRole('button', { name: 'Stop all' }));
    expect(server.calls('chatThreads.stopAll').map((c) => c.params)).toEqual([{ sessionId: SID }]);
  });

  it('marks a successful review once and keeps the selected patch when Ready changes to Done', async () => {
    const { mouse, server, panel, items } = await start();
    server.handlers['chatThreads.diff'] = () => {
      throw new RpcFail('NOT_FOUND', 'File unavailable');
    };
    await mouse.click(panel.getByRole('button', { name: 'Review' }));
    const refresh = await screen.findByRole('button', { name: 'Refresh files' });
    expect(server.calls('chatThreads.reviewed')).toHaveLength(0);
    server.handlers['chatThreads.diff'] = (p) => ({
      files,
      ...((p as { path?: string }).path && { diff: '+<script>hello</script>' }),
    });
    await mouse.click(refresh);
    await mouse.click(await screen.findByRole('button', { name: /test.md/ }));
    await screen.findByText('+<script>hello</script>');
    items[0] = { ...ready, state: 'done' };
    server.push('sessions.changed', { sessionIds: ['child'] });
    await panel.findByText('Done · 1');
    expect(screen.getByText('+<script>hello</script>')).toBeTruthy();
    expect(server.calls('chatThreads.diff')).toHaveLength(3);
    expect(server.calls('chatThreads.reviewed').map((c) => c.params)).toEqual([
      { sessionId: 'child' },
    ]);
  });

  it('pages a large patch and refreshes the list when a file disappears', async () => {
    const { mouse, server, panel } = await start();
    const diff = '+data\n'.repeat(300) + '+last';
    server.handlers['chatThreads.diff'] = () => ({ files, diff });
    await mouse.click(panel.getByRole('button', { name: 'Review' }));
    const file = await screen.findByRole('button', { name: /test.md/ });
    await mouse.click(file);
    expect(screen.queryByText('+last')).toBeNull();
    await mouse.click(await screen.findByRole('button', { name: 'Show more lines' }));
    await screen.findByText('+last');
    server.handlers['chatThreads.diff'] = (params) => {
      if ((params as { path?: string }).path) throw new RpcFail('NOT_FOUND');
      return { files: [] };
    };
    await mouse.click(file);
    await screen.findByText('No changes since this thread started.');
    expect(server.calls('chatThreads.reviewed')).toHaveLength(1);
  });

  it('does not count a review closed before the first result', async () => {
    const { mouse, server, panel } = await start();
    const pending = Promise.withResolvers<{ files: typeof files }>();
    server.handlers['chatThreads.diff'] = () => pending.promise;
    await mouse.click(panel.getByRole('button', { name: 'Review' }));
    await screen.findByText('Loading changes…');
    await mouse.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    pending.resolve({ files });
    await mouse.click(panel.getByRole('button', { name: 'Refresh threads' }));
    expect(server.calls('chatThreads.reviewed')).toHaveLength(0);
  });

  it('keeps a removed thread readable with a link back and no composer or review', async () => {
    const { app, workspace } = await renderChat({
      capabilities,
      items: [user('first'), user('second')],
    });
    workspace.panel = 'files';
    app.chats.get(SID)!.summary = summary(SID, {
      threadOf: { coordinatorId: 'lead', title: 'Release' },
      chatThread: {
        ...ready,
        sessionId: SID,
        coordinatorId: 'lead',
        worktree: 'removed',
        branchKept: true,
      },
    });
    await screen.findByText(/This thread’s worktree was removed/);
    expect(screen.getByRole('button', { name: 'In Release' })).toBeTruthy();
    expect(screen.getAllByText('Coordinator’s task')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    for (const name of ['Copy resume command', 'Files panel', 'Git panel', 'Processes panel']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    await fireEvent.keyDown(window, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('button', { name: 'Hide files' })).toBeNull();
  });
});
