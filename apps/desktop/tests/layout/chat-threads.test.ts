import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { CHAT_THREADS_CAPABILITY, type ChatThread } from '@threadgarden/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BucketsHarness from './BucketsHarness.svelte';
import ChatList from '../../src/lib/components/layout/ChatList.svelte';
import { advertise, here, setup, summary, setupTwoMachines, M1 } from './harness';
import type { FakeServer } from '../service/fake-ws';

const thread = (sessionId: string, over: Partial<ChatThread> = {}): ChatThread => ({
  sessionId,
  coordinatorId: 'parent',
  title: 'Work on ' + sessionId,
  agent: 'codex',
  state: 'working',
  branch: 'work/' + sessionId,
  base: 'abc',
  position: 0,
  worktree: 'present',
  hasChat: true,
  ...over,
});
const group = () =>
  summary('parent', {
    threads: [thread('one'), thread('two', { position: 1, state: 'queued', hasChat: false })],
  });
const serve = (server: FakeServer) => {
  advertise(server, CHAT_THREADS_CAPABILITY);
  server.handlers['sessions.list'] = () => ({ items: [group(), summary('other')] });
};
const options = () => screen.getAllByRole('option');
const ids = () => options().map((r) => r.dataset.sessionId);
const list = () => screen.getByRole('listbox');
const arrow = (open: boolean) =>
  screen.getByRole('button', { name: (open ? 'Hide' : 'Show') + ' threads in Chat parent' });
beforeEach(() => localStorage.clear());

describe('nested chat list', () => {
  it('archives a stopped queue entry directly without resolving it as a chat', async () => {
    const { server, context } = await setup((s) => {
      serve(s);
      const lead = group();
      lead.threads!.push(
        thread('stopped', {
          state: 'stopped',
          hasChat: false,
          canArchive: true,
          worktree: 'removed',
          branch: '',
        }),
      );
      s.handlers['sessions.list'] = () => ({ items: [lead] });
      s.handlers['chat.setBucket'] = () => ({
        updated: 0,
        skipped: [{ sessionId: 'stopped', reason: 'NOT_FOUND' }],
      });
    });
    render(ChatList, { context });
    await screen.findByText('Work on stopped');
    await fireEvent.keyDown(list(), { key: 'End' });
    await fireEvent.keyDown(list(), { key: 'e' });
    await screen.findByText(/Some threads could not be moved/);
    expect(server.calls('chat.setBucket')[0]?.params).toEqual({
      sessionIds: ['stopped'],
      bucket: 'archived',
      stoppedThreadsOnly: true,
    });
    expect(server.calls('sessions.summaries')).toHaveLength(0);
  });

  it('shows each chat’s running tasks and prefers live updates for an open child', async () => {
    const { server, context, app } = await setup((s) => {
      serve(s);
      s.handlers['sessions.list'] = () => ({
        items: [
          summary('parent', {
            runningTasks: 3,
            threads: [thread('one', { runningTasks: 2 }), thread('two')],
          }),
        ],
      });
    });
    render(ChatList, { context });
    await screen.findByText('Work on one');
    expect(options()[0]?.textContent).toContain('3 running');
    expect(options()[1]?.textContent).toContain('2 running');
    expect(options()[1]?.textContent).toContain('Working');
    expect(options()[2]?.textContent).not.toContain('running');
    expect(server.calls('chat.open')).toHaveLength(0);
    await app.chats.open('one');
    server.push('chat.tasks', {
      sessionId: 'one',
      seq: 2,
      tasks: [
        { taskId: 's', kind: 'shell', description: 'Build', status: 'running', startedAt: 1 },
      ],
    });
    await waitFor(() => expect(options()[1]?.textContent).toContain('1 running'));
    server.push('chat.tasks', { sessionId: 'one', seq: 3, tasks: [] });
    await waitFor(() => expect(options()[1]?.textContent).not.toContain('running'));
    expect(options()[0]?.textContent).toContain('3 running');
  });

  it('pages and counts roots, with no child requests for display or navigation', async () => {
    const { server, context, app } = await setup((s) => {
      serve(s);
      s.handlers['sessions.list'] = (p) =>
        (p as { cursor?: string }).cursor === 'next'
          ? { items: [summary('last')] }
          : { items: [group()], nextCursor: 'next' };
    });
    render(ChatList, { context });
    await screen.findByText('Chat last');
    expect(ids()).toEqual(['parent', 'one', 'two', 'last']);
    expect(options()[1]?.getAttribute('aria-posinset')).toBe('2');
    expect(options()[1]?.getAttribute('aria-setsize')).toBe('4');
    expect(options()[2]?.getAttribute('aria-disabled')).toBe('true');
    expect(options()[0]?.textContent).toContain('1 working · 1 queued');
    expect(server.calls('places.counts').at(-1)?.params).toEqual({ nest: true });
    const requests = server
      .calls('sessions.list')
      .map((c) => c.params as { order?: string; nest?: boolean; cursor?: string });
    const pages = requests.filter((r) => r.order);
    expect(pages.map((r) => r.cursor)).toContain('next');
    expect(pages.every((r) => r.nest)).toBe(true);
    expect(requests.filter((r) => !r.order).every((r) => !r.nest)).toBe(true);
    list().focus();
    await userEvent.keyboard('{Home}{ArrowDown}{ArrowLeft}');
    expect(list().getAttribute('aria-activedescendant')).toBe('chat-row-parent');
    await userEvent.keyboard('{ArrowLeft}{ArrowDown}');
    expect(ids()).toEqual(['parent', 'last']);
    expect(list().getAttribute('aria-activedescendant')).toBe('chat-row-last');
    await userEvent.keyboard('{ArrowUp}{ArrowRight}{ArrowDown}{ArrowDown}{Enter}');
    expect(app.tabs.open).toEqual([]);
    await userEvent.keyboard('{ArrowUp}{Enter}');
    expect(app.tabs.active).toBe(here('one'));
    // The coordinator owns the top-level tab. Only its background summary is needed.
    expect(app.tabs.layout.tabs).toEqual([{ id: here('parent') }]);
    expect(server.calls('sessions.summaries').map((c) => c.params)).toEqual([
      { sessionIds: ['parent'] },
    ]);
    await userEvent.click(arrow(true));
    expect(list().getAttribute('aria-activedescendant')).toBe('chat-row-parent');
    expect(app.tabs.active).toBe(here('one'));
  });
  it('persists explicit folds on reload but reveals groups temporarily in search', async () => {
    const { context, app } = await setup(serve);
    const view = render(ChatList, { context });
    await screen.findByText('Work on one');
    await userEvent.click(arrow(true));
    expect(app.tabs.open).toEqual([]);
    view.unmount();
    render(ChatList, { context });
    expect(ids()).toEqual(['parent', 'other']);
    await app.sessions.setQuery('one');
    await screen.findByText('Work on one');
    await app.sessions.setQuery('');
    await waitFor(() => expect(ids()).toEqual(['parent', 'other']));
  });
  it('keeps folding in memory while web storage is unavailable', async () => {
    const { context, app } = await setup(serve);
    const block = () => {
      throw new Error('Storage disabled');
    };
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(block);
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(block);
    try {
      render(ChatList, { context });
      await screen.findByText('Work on one');
      await userEvent.click(arrow(true));
      await app.sessions.refetch();
      expect(ids()).toEqual(['parent', 'other']);
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });

  it('refuses the whole action when a selected child has disappeared', async () => {
    const { context, server } = await setup((s) => {
      serve(s);
      s.handlers['sessions.summaries'] = () => ({ items: [] });
    });
    render(ChatList, { context });
    await screen.findByText('Work on one');
    await fireEvent.click(options()[1]!, { ctrlKey: true });
    await fireEvent.click(options()[3]!, { ctrlKey: true });
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no longer available');
    expect(server.calls('chat.setBucket')).toHaveLength(0);
    expect(server.calls('chat.end')).toHaveLength(0);
  });

  it('renames the focused child using its own current title', async () => {
    const { context, server } = await setup((s) => {
      serve(s);
      s.handlers['sessions.summaries'] = () => ({
        items: [summary('one', { title: 'Current child title' })],
      });
      s.handlers['meta.update'] = () => ({});
    });
    render(ChatList, { context });
    await screen.findByText('Work on one');
    list().focus();
    await userEvent.keyboard('{Home}{ArrowDown}{F2}');
    const input = (await screen.findByRole('textbox', { name: /chat title/i })) as HTMLInputElement;
    expect(input.value).toBe('Current child title');
    await userEvent.clear(input);
    await userEvent.type(input, 'Revised title{Enter}');
    await waitFor(() =>
      expect(server.calls('meta.update').at(-1)?.params).toEqual({
        sessionId: 'one',
        customTitle: 'Revised title',
      }),
    );
  });

  it('drops hidden selections and resolves real summaries only for actions', async () => {
    const { context, server } = await setup((s) => {
      serve(s);
      s.handlers['sessions.summaries'] = () => ({ items: [summary('one', { cwd: '/child' })] });
      s.handlers['chat.setBucket'] = () => ({ updated: 2, skipped: [] });
    });
    render(ChatList, { context });
    await screen.findByText('Work on one');
    await fireEvent.click(options()[1]!, { ctrlKey: true });
    await screen.findByText('1 selected');
    await userEvent.click(arrow(true));
    expect(screen.queryByRole('toolbar')).toBeNull();
    await userEvent.click(arrow(false));
    await fireEvent.click(options()[1]!, { ctrlKey: true });
    await fireEvent.click(options()[3]!, { shiftKey: true });
    await screen.findByText('2 selected');
    await userEvent.click(screen.getByRole('button', { name: 'Make active' }));
    await waitFor(() => expect(server.calls('chat.setBucket')).toHaveLength(1));
    expect(server.calls('sessions.summaries').map((c) => c.params)).toEqual([
      { sessionIds: ['one'] },
    ]);
    expect(server.calls('chat.setBucket')[0]?.params).toEqual({
      sessionIds: ['one', 'other'],
      bucket: 'active',
    });
  });
  it.each(['running', 'needsYou', 'archived'] as const)(
    'shows a standalone thread in %s',
    async (kind) => {
      const { context, app } = await setup((s) => {
        serve(s);
        s.handlers['sessions.list'] = (p) => {
          if ((p as { place: { kind: string } }).place.kind !== kind) return { items: [group()] };
          const child = summary('one', { threadOf: { coordinatorId: 'parent', title: 'Parent' } });
          return { items: kind === 'archived' ? [child] : [group(), child] };
        };
      });
      render(ChatList, { context });
      await screen.findByText('Work on one');
      app.places.select({ kind });
      await screen.findByText('in Parent');
      expect(ids()).toEqual(kind === 'archived' ? ['one'] : ['parent', 'one']);
      expect(screen.queryByRole('button', { name: /threads in/ })).toBeNull();
    },
  );
  it('asks once before a multi-machine archive and never offers to stop a machine’s one selected chat', async () => {
    const feed = (s: FakeServer, title: string, reason: string) => {
      serve(s);
      s.handlers['sessions.list'] = () => ({ items: [{ ...group(), title }] });
      s.handlers['chat.setBucket'] = () => ({
        updated: 0,
        skipped: [{ sessionId: 'parent', reason }],
      });
    };
    const { context, server, remote } = await setupTwoMachines({
      configure: (s) => feed(s, 'Local coordinator', 'THREADS_RUNNING'),
      configureRemote: (s) => feed(s, 'Remote coordinator', 'LIVE'),
    });
    render(BucketsHarness, { context });
    const select = async () => {
      await fireEvent.click(await screen.findByText('Local coordinator'), { ctrlKey: true });
      await fireEvent.click(await screen.findByText('Remote coordinator'), { ctrlKey: true });
      await userEvent.click(screen.getByRole('button', { name: 'Archive' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog.textContent).toContain('ignored files');
      expect(dialog.textContent).not.toContain('Stop all');
    };
    await select();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    for (const s of [server, remote]) expect(s.calls('chat.setBucket')).toHaveLength(0);
    await select();
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await screen.findByText(/still working or queued/);
    await screen.findByText(/was not archived because Threadgarden is running it/);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    for (const s of [server, remote]) {
      expect(s.calls('chat.setBucket')).toHaveLength(1);
      expect(s.calls('chatThreads.stopAll')).toHaveLength(0);
      expect(s.calls('chat.end')).toHaveLength(0);
    }
  });

  it('keys folds and child actions by machine when session ids are identical', async () => {
    const { context, app } = await setupTwoMachines({
      configure: serve,
      configureRemote: (s) => {
        serve(s);
        s.handlers['sessions.list'] = () => ({ items: [{ ...group(), title: 'Remote parent' }] });
      },
    });
    render(ChatList, { context });
    await screen.findByText('Remote parent');
    expect(screen.getAllByText('Work on one')).toHaveLength(2);
    await userEvent.click(arrow(true));
    await userEvent.click(screen.getByText('Work on one'));
    expect(app.tabs.active).toBe(M1 + '/one');
  });
});
