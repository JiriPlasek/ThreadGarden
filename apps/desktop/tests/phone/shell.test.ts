import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import AppShell from '../../src/lib/components/layout/AppShell.svelte';
import PhoneShell from '../../src/lib/components/phone/PhoneShell.svelte';
import { PhoneNavState } from '../../src/lib/state/phone-nav.svelte';
import { M1, project, setupTwoMachines, summary } from '../layout/harness';
import type { ChatRef } from '../../src/lib/state/refs';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

describe('the phone navigation', () => {
  it('goes down one entry per level, and back up one level at a time', () => {
    const ops: string[] = [];
    const nav = new PhoneNavState();
    nav.bind({
      push: (l, o) => void ops.push(`push ${l}${o?.dialog ? ' dialog' : ''}`),
      replace: (l) => void ops.push(`replace ${l}`),
      back: (n) => void ops.push(`back ${n}`),
    });
    // A chat opened from the places (search, an alert) still has its list above it.
    nav.go('chat');
    expect(ops).toEqual(['push list', 'push chat']);
    expect(nav.level).toBe('chat');
    nav.up();
    expect(ops.at(-1)).toBe('back 1');
    // The history moved: the level follows it.
    nav.popped('list');
    expect(nav.level).toBe('list');
    nav.go('places');
    expect(ops.at(-1)).toBe('back 1');
    nav.popped(undefined);
    expect(nav.level).toBe('places');
    nav.up();
    expect(ops.at(-1)).toBe('back 1');
    expect(ops).toHaveLength(4);
  });

  it('Back with a dialog open closes the dialog and keeps the level', () => {
    const ops: string[] = [];
    const nav = new PhoneNavState();
    let closed = 0;
    nav.onCloseDialogs(() => closed++);
    nav.bind({
      push: (l, o) => void ops.push(`push ${l}${o?.dialog ? ' dialog' : ''}`),
      replace: (l) => void ops.push(`replace ${l}`),
      back: (n) => void ops.push(`back ${n}`),
    });
    nav.go('list');
    nav.dialogOpened();
    expect(ops.at(-1)).toBe('push list dialog');
    // Back: the history leaves the dialog's entry.
    nav.popped('list');
    expect(closed).toBe(1);
    expect(nav.level).toBe('list');
    // It closes: its entry is already gone.
    nav.dialogClosed();
    expect(ops).toEqual(['push list', 'push list dialog']);

    // Closed by itself (its X): its entry goes.
    nav.dialogOpened();
    nav.dialogClosed();
    expect(ops.slice(-2)).toEqual(['push list dialog', 'back 1']);

    // New chat starting a chat: the dialog's entry becomes the chat's.
    nav.dialogOpened();
    nav.go('chat');
    expect(ops.slice(-2)).toEqual(['push list dialog', 'replace chat']);
    nav.dialogClosed();
    expect(ops.at(-1)).toBe('replace chat');
    expect(nav.level).toBe('chat');
  });

  it('carries a machine and coordinator only on the group path, including a dialog', () => {
    const nav = new PhoneNavState();
    const coordinator = { machineId: M1, sessionId: 'lead' };
    const push = vi.fn(),
      replace = vi.fn(),
      back = vi.fn(),
      close = vi.fn();
    nav.bind({ push, replace, back });
    nav.onCloseDialogs(close);
    nav.go('threads', coordinator);
    expect(push.mock.calls).toEqual([
      ['list', undefined],
      ['threads', { coordinator }],
    ]);
    nav.dialogOpened();
    expect(push).toHaveBeenLastCalledWith('threads', { coordinator, dialog: true });
    nav.popped('threads', coordinator);
    expect(close).toHaveBeenCalledOnce();
    expect(nav.level).toBe('threads');
    nav.go('chat', coordinator);
    expect(push).toHaveBeenLastCalledWith('chat', { coordinator });
    nav.up();
    expect(back).toHaveBeenLastCalledWith(1);
    nav.popped('threads', coordinator);
    expect(nav.coordinator).toEqual(coordinator);
    nav.dialogOpened();
    nav.go('chat', coordinator);
    expect(replace).toHaveBeenCalledWith('chat', { coordinator });
    // Recent chats replaces this path. Pop its dialog and chat before replacing Threads.
    nav.dialogOpened();
    nav.go('chat');
    expect(back).toHaveBeenLastCalledWith(2);
    nav.popped('threads', coordinator);
    expect(replace).toHaveBeenLastCalledWith('chat');
    expect(nav.coordinator).toBeUndefined();
    nav.up();
    expect(back).toHaveBeenLastCalledWith(1);
    nav.popped('list');
    expect(nav.level).toBe('list');
    nav.popped('threads');
    expect(replace).toHaveBeenLastCalledWith('list');
    expect(nav.level).toBe('list');
  });

  it('returns to the same group, unless an alert opens a chat directly', () => {
    const nav = new PhoneNavState();
    const coordinator = { machineId: M1, sessionId: 'lead' };
    nav.go('threads', coordinator);
    nav.go('chat', coordinator);
    nav.up();
    expect(nav.level).toBe('threads');
    expect(nav.coordinator).toEqual(coordinator);
    nav.go('chat');
    expect(nav.coordinator).toBeUndefined();
    nav.up();
    expect(nav.level).toBe('list');
    nav.up();
    expect(nav.level).toBe('places');
  });

  it('without a page history, Back shows the level above at once', () => {
    const nav = new PhoneNavState();
    nav.go('chat');
    nav.up();
    expect(nav.level).toBe('list');
    nav.up();
    expect(nav.level).toBe('places');
  });
});

const start = () =>
  setupTwoMachines({
    configureRemote: (s) => {
      s.handlers['projects.list'] = () => [project('p1', 'tg-cli')];
      s.handlers['sessions.list'] = () => ({ items: [summary('r1', { title: 'Fix the parser' })] });
    },
  });

describe('the phone shell', () => {
  it.each([0, 5000])(
    'can approve a missed request when status precedes hello (%i ms grace)',
    async (dropGraceMs) => {
      const { app, context, remote } = await setupTwoMachines({ dropGraceMs });
      const nav = new PhoneNavState();
      await app.tabs.restore();
      const sessionId = 'r1';
      app.tabs.openTab({ machineId: M1, sessionId });
      const chat = app.scopes.get(M1)!.chats.get(sessionId)!;
      await waitFor(() => expect(chat.loaded).toBe(true));
      const request = {
        kind: 'permissionRequest',
        id: 'permission:q',
        requestId: 'q',
        toolName: 'Bash',
        input: { command: 'npm test' },
        variant: 'tool',
        suggestions: [],
        state: 'pending',
      };
      const status = { sessionId, seq: 3, status: 'needsYou', waitingFor: 'Bash' };
      const hello = remote.handlers.hello!;
      remote.handlers.hello = (p) => {
        // The service starts broadcasting as soon as the device connects.
        remote.push('chat.status', status);
        return hello(p);
      };
      remote.handlers['chat.since'] = (p) => ({
        events: [{ sessionId, seq: 2, items: [request] }, status].filter(
          (e) => e.seq > (p as { seq: number }).seq,
        ),
        seq: 3,
      });
      remote.handlers['chat.respond'] = () => ({});
      remote.drop(4502);
      await waitFor(() => expect(remote.calls('chat.since')).toHaveLength(1));
      expect(chat.status).toBe('needsYou');
      nav.go('chat');
      render(PhoneShell, { context, props: { nav } });
      const allow = await screen.findByRole('button', { name: 'Allow' });
      await userEvent.click(allow);
      expect(remote.calls('chat.respond').map((c) => c.params)).toEqual([
        { sessionId, requestId: 'q', decision: 'allow' },
      ]);
    },
  );

  it('shows one column at a time: places, then chats, then a chat, and back', async () => {
    const env = await start();
    const nav = new PhoneNavState();
    render(PhoneShell, { context: env.context, props: { nav } });
    const places = await screen.findByRole('navigation', { name: 'Places' });
    expect(screen.queryByRole('region', { name: 'Chat list' })).toBeNull();
    expect(document.documentElement.hasAttribute('data-phone')).toBe(true);

    const group = within(places).getByRole('group', { name: 'Ubuntu PC' });
    await userEvent.click(await within(group).findByRole('button', { name: /tg-cli/ }));
    const list = await screen.findByRole('region', { name: 'Chat list' });
    expect(screen.queryByRole('navigation', { name: 'Places' })).toBeNull();

    await userEvent.click(await within(list).findByRole('option', { name: /Fix the parser/ }));
    await waitFor(() => expect(nav.level).toBe('chat'));
    expect(env.app.tabs.active).toBe(`${M1}/r1`);
    expect(screen.queryByRole('region', { name: 'Chat list' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Back to chats' }));
    expect(await screen.findByRole('region', { name: 'Chat list' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to places' }));
    expect(await screen.findByRole('navigation', { name: 'Places' })).toBeTruthy();
  });

  it('a chat opened elsewhere (New chat, Recent chats) is shown; closing the last returns to the list', async () => {
    const env = await start();
    await env.app.tabs.restore();
    const nav = new PhoneNavState();
    render(PhoneShell, { context: env.context, props: { nav } });
    await screen.findByRole('navigation', { name: 'Places' });
    env.app.tabs.openTab({ machineId: M1, sessionId: 'r1' });
    await waitFor(() => expect(nav.level).toBe('chat'));
    env.app.tabs.close({ machineId: M1, sessionId: 'r1' });
    await waitFor(() => expect(nav.level).toBe('list'));
  });

  it('an opened alert shows its chat, also when it is the active tab already', async () => {
    const env = await start();
    await env.app.tabs.restore();
    env.app.tabs.openTab({ machineId: M1, sessionId: 'r1' });
    const nav = new PhoneNavState();
    let open: ((chat: ChatRef) => void) | undefined;
    const onOpenChat = async (cb: (chat: ChatRef) => void) => {
      open = cb;
      return () => {};
    };
    render(PhoneShell, { context: env.context, props: { nav, onOpenChat } });
    await screen.findByRole('navigation', { name: 'Places' });
    await waitFor(() => expect(open).toBeDefined());
    const workspace = env.app.workspaces.of(`${M1}/r1`);
    const file = workspace.open({ kind: 'file', path: 'README.md' });
    expect(workspace.active).toBe(file);
    open!({ machineId: M1, sessionId: 'r1' });
    await waitFor(() => expect(nav.level).toBe('chat'));
    expect(env.app.tabs.active).toBe(`${M1}/r1`);
    expect(workspace.active).toBe('chat');
    expect(workspace.tabs.map((t) => t.id)).toContain(file);
    // Its title is in the phone's bar.
    expect(await screen.findByText('Chat r1', { selector: 'header span' })).toBeTruthy();
  });

  it('AppShell picks the phone shell: no tabs bar, no agents strip, no resizable columns', async () => {
    const env = await start();
    render(AppShell, { context: env.context });
    await screen.findByRole('navigation', { name: 'Places' });
    expect(document.querySelector('[data-phone-shell]')).not.toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('separator', { name: /resize/i })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Chat list' })).toBeNull();
  });
});
