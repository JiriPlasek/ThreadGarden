import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ChatThread } from '@threadgarden/protocol';
import PhoneShell from '../../src/lib/components/phone/PhoneShell.svelte';
import { PhoneNavState } from '../../src/lib/state/phone-nav.svelte';
import type { ChatRef } from '../../src/lib/state/refs';
import { M1, project, setupTwoMachines, summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

const lead = { machineId: M1, sessionId: 'lead' };
const question: ChatThread = {
  sessionId: 'child',
  coordinatorId: 'lead',
  title: 'Fix parser',
  agent: 'codex',
  state: 'needsYou',
  branch: 'threads/parser',
  base: '1234567890',
  position: 0,
  worktree: 'present',
};
const ready: ChatThread = {
  ...question,
  sessionId: 'ready',
  title: 'Add docs',
  state: 'ready',
  position: 1,
};
const queued: ChatThread = {
  ...question,
  sessionId: 'queue',
  title: 'Check build',
  state: 'queued',
  position: 2,
};
const m2 = 'machine-2';
const start = async (items: ChatThread[] = [question], machineId = M1) => {
  let title: string | null = 'Release';
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', 'chat-threads'],
    more: [{ id: m2, name: 'Work PC', capabilities: ['remote', 'chat-threads'] }],
    configureRemote(s) {
      s.handlers['projects.list'] = () => [project('p1', 'tg-cli')];
      s.handlers['sessions.list'] = () => ({
        items: [summary('lead', { title: 'Release', threads: items })],
      });
      s.handlers['sessions.summaries'] = (p) => ({
        items: (p as { sessionIds: string[] }).sessionIds.flatMap((id) => {
          if (id === 'lead') return title ? [summary(id, { title })] : [];
          const child = items.find((t) => t.sessionId === id);
          return child && child.state !== 'queued'
            ? [
                summary(id, {
                  title: child.title,
                  bucket: child.worktree === 'removed' ? 'archived' : 'active',
                }),
              ]
            : [];
        }),
      });
      s.handlers['chatThreads.list'] = () => ({ items });
      s.handlers['chatThreads.stop'] = () => ({});
      s.handlers['chatThreads.reviewed'] = () => ({});
      s.handlers['chatThreads.diff'] = (p) => ({
        files: [{ path: 'readme.md', added: 1, removed: 0 }],
        ...((p as { path?: string }).path && { diff: '+Documentation' }),
      });
    },
  });
  const other = env.others[m2]!;
  other.handlers['chatThreads.list'] = () => ({ items: [{ ...question, title: 'Other machine' }] });
  await env.app.tabs.restore();
  const nav = new PhoneNavState();
  let open: ((ref: ChatRef) => void) | undefined;
  const onOpenChat = async (cb: (ref: ChatRef) => void) => {
    open = cb;
    return () => {};
  };
  render(PhoneShell, { context: env.context, props: { nav, onOpenChat } });
  const places = await screen.findByRole('navigation', { name: 'Places' });
  if (machineId === M1) {
    const group = within(places).getByRole('group', { name: 'Ubuntu PC' });
    await userEvent.click(await within(group).findByRole('button', { name: /tg-cli/ }));
    const list = await screen.findByRole('region', { name: 'Chat list' });
    await userEvent.click(
      await within(list).findByRole('button', { name: 'Show threads in Release' }),
    );
  } else nav.go('threads', { ...lead, machineId });
  return {
    ...env,
    nav,
    other,
    alert: (ref: ChatRef) => open!(ref),
    rename: (name: string | null) => {
      title = name;
      env.remote.push('sessions.changed', { sessionIds: ['lead'] });
    },
  };
};

describe('Threads on the phone', () => {
  it('answers on the selected machine, returns to the renamed group and reopens its active child', async () => {
    const { app, nav, remote, other, rename } = await start();
    await screen.findByText('Threads in Release');
    expect(remote.calls('chatThreads.list')[0]?.params).toEqual({ sessionId: 'lead' });
    expect(other.calls('chatThreads.list')).toHaveLength(0);
    expect(app.tabs.active).toBeNull();
    rename('Ship');
    await screen.findByText('Threads in Ship');
    const workspace = app.workspaces.of(M1 + '/child');
    for (let i = 0; i < 2; i++) {
      const file = workspace.open({ kind: 'file', path: 'README.md' });
      expect(workspace.active).toBe(file);
      await userEvent.click(await screen.findByRole('button', { name: 'Answer' }));
      expect(app.tabs.active).toBe(M1 + '/child');
      expect(workspace.active).toBe('chat');
      expect(workspace.tabs.map((tab) => tab.id)).toContain(file);
      expect(nav.coordinator).toEqual(lead);
      await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
      await screen.findByText('Threads in Ship');
    }
    await userEvent.click(screen.getByRole('button', { name: 'Back to chats' }));
    expect(nav.level).toBe('list');
    const count = remote.calls('chatThreads.list').length;
    rename('Inactive');
    await screen.findByRole('region', { name: 'Chat list' });
    expect(remote.calls('chatThreads.list')).toHaveLength(count);
    expect(remote.calls('chatThreads.reviewed')).toHaveLength(0);
  });

  it('shows archived children, and allows stopping a queued child without a chat', async () => {
    const { remote } = await start([{ ...ready, worktree: 'removed', branchKept: true }, queued]);
    await screen.findByText(/Archived/, { selector: 'p' });
    expect(screen.getByText('Worktree removed · Branch kept')).toBeTruthy();
    const row = screen.getByText('Check build').closest('li')!;
    expect(within(row).queryByRole('button', { name: 'Open' })).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: 'Stop' }));
    expect(remote.calls('chatThreads.stop')[0]?.params).toEqual({ sessionId: 'queue' });
  });

  it('reviews a file on the paired service and Back dismisses only Review', async () => {
    const { remote, nav } = await start([ready]);
    const button = await screen.findByRole('button', { name: 'Review' });
    expect(remote.calls('chatThreads.reviewed')).toHaveLength(0);
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: /Review · Add docs/ });
    await userEvent.click(await within(dialog).findByRole('button', { name: /readme.md/ }));
    await within(dialog).findByText('+Documentation');
    expect(remote.calls('chatThreads.reviewed').map((c) => c.params)).toEqual([
      { sessionId: 'ready' },
    ]);
    expect(remote.calls('chatThreads.diff').at(-1)?.params).toEqual({
      sessionId: 'ready',
      path: 'readme.md',
    });
    nav.up();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(nav.level).toBe('threads');
    nav.up();
    expect(nav.level).toBe('list');
  });

  it('switching through Recent chats drops the old group even with the dialog on top', async () => {
    const { app, nav } = await start([question, ready]);
    await userEvent.click(await screen.findByRole('button', { name: 'Answer' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Recent chats (2)' }));
    const recent = await screen.findByRole('dialog', { name: 'Recent chats' });
    await userEvent.click(within(recent).getByRole('button', { name: /^Chat child/ }));
    await screen.findByRole('button', { name: 'Back to chats' });
    expect(app.tabs.active).toBe(M1 + '/child');
    expect(nav.coordinator).toBeUndefined();
    nav.up();
    expect(nav.level).toBe('list');
  });

  it('an alert over Review opens the matching chat on a different machine directly', async () => {
    const { app, nav, alert } = await start([ready]);
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
    await screen.findByRole('dialog', { name: /Review/ });
    alert({ machineId: m2, sessionId: 'ready' });
    await screen.findByRole('button', { name: 'Back to chats' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(app.tabs.active).toBe(m2 + '/ready');
    nav.up();
    expect(nav.level).toBe('list');
  });

  it('offers retry on failure, an empty state and Back even after the coordinator disappears', async () => {
    const items: ChatThread[] = [];
    const { nav, remote, rename } = await start(items);
    await screen.findByText('No threads in this chat.');
    remote.handlers['chatThreads.list'] = () => {
      throw new RpcFail('NOT_FOUND', 'Read failed');
    };
    const refresh = screen.getByRole('button', { name: 'Refresh threads' });
    await userEvent.click(refresh);
    await screen.findByRole('alert');
    items.push(question);
    remote.handlers['chatThreads.list'] = () => ({ items });
    await userEvent.click(refresh);
    await screen.findByRole('button', { name: 'Answer' });
    rename(null);
    await screen.findByText('This coordinator is no longer available.');
    await userEvent.click(screen.getByRole('button', { name: 'Back to chats' }));
    expect(nav.level).toBe('list');
  });

  it('disables the group while disconnected, leaving Back available', async () => {
    const { nav, remote } = await start();
    await screen.findByRole('button', { name: 'Answer' });
    remote.refuse = true;
    remote.drop();
    await screen.findByText(/Threads will be available when Ubuntu PC reconnects/);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Back to chats' }));
    expect(nav.level).toBe('list');
  });

  it('does not fall back to another machine when the owner is unpaired', async () => {
    const { nav, remote } = await start([], 'gone');
    await screen.findByText('This machine is no longer paired.');
    expect(remote.calls('chatThreads.list')).toHaveLength(0);
    nav.up();
    expect(nav.level).toBe('list');
  });
});
