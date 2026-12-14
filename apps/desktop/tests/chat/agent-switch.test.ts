import { tick } from 'svelte';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { AGENT_SWITCH_CAPABILITY } from '@threadgarden/protocol';
import { expect, it } from 'vitest';
import ChatHeader from '../../src/lib/components/chat/ChatHeader.svelte';
import { advertise, here, setup, setupTwoMachines, M1, summary } from '../layout/harness';
import { SCOPE_CONTEXT } from '../../src/lib/state/context';

const view = (sessionId: string, activeId: string | undefined, peerId: string) => ({
  summary: summary(sessionId, {
    live: true,
    status: 'idle',
    ...(activeId ? { agentPair: { peerId, activeId, firstId: 'a' } } : {}),
  }),
  header: {},
  items: [{ id: 'one', kind: 'user', text: sessionId, ts: sessionId === 'a' ? 100 : 200 }],
  seq: 0,
  hasMore: false,
  tasks: [],
});

it('switches in the same tab, reuses both sessions and keeps their turns ordered', async () => {
  let target: string | undefined;
  const { app, server, context } = await setup((s) => {
    advertise(s, AGENT_SWITCH_CAPABILITY);
    s.handlers['chat.open'] = (params) => {
      const id = (params as { sessionId: string }).sessionId;
      return view(id, target, id === 'a' ? (target ?? '') : 'a');
    };
    s.handlers['chat.switchAgent'] = (params) => {
      target = (params as { targetSessionId: string }).targetSessionId;
      return { sessionId: target };
    };
  });
  await app.chats.open('a');
  app.tabs.openTab(here('a'));
  const original = app.chats.get('a')!;
  render(ChatHeader, { context, props: { chat: original } });
  await userEvent.click(screen.getByRole('button', { name: 'Switch agent' }));
  expect(server.calls('chat.switchAgent')).toHaveLength(0);
  await userEvent.click(await screen.findByRole('button', { name: 'Switch to Codex' }));
  await waitFor(() => expect(app.tabs.active).toBe(here(target!)));
  expect(app.tabs.open).toEqual([here(target!)]);
  expect(target).toMatch(/^codex-/);
  const codex = app.chats.get(target!)!;
  expect(codex.peer).toBe(original);
  expect(codex.conversationItems.map((i) => i.kind === 'user' && i.text)).toEqual(['a', target]);
  expect([...codex.providers!.values()]).toEqual(['claude', 'codex']);
  expect(await app.chats.switchAgent(target!)).toBe('a');
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('cancels a pending agent switch before the turn ends', async () => {
  const { app, server, context } = await setup((s) => {
    advertise(s, AGENT_SWITCH_CAPABILITY);
    s.handlers['chat.open'] = () => view('a', undefined, '');
  });
  await app.chats.open('a');
  app.tabs.openTab(here('a'));
  const chat = app.chats.get('a')!;
  chat.status = 'working';
  render(ChatHeader, { context, props: { chat } });
  await userEvent.click(screen.getByRole('button', { name: 'Switch agent' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Wait for this turn' }));
  const cancel = await screen.findByRole('button', { name: 'Cancel agent switch' });
  // The dialog releases its body pointer lock after the exit transition.
  await waitFor(() => expect(getComputedStyle(document.body).pointerEvents).not.toBe('none'));
  await userEvent.click(cancel);
  chat.status = 'idle';
  await tick();
  expect(screen.getByRole('button', { name: 'Switch agent' })).toBeTruthy();
  expect(server.calls('chat.switchAgent')).toHaveLength(0);
  expect(server.calls('chat.interrupt')).toHaveLength(0);
  expect(app.tabs.active).toBe(here('a'));
});

it.each([true, false])(
  'routes a busy remote switch to its own machine, interrupt=%s',
  async (interrupt) => {
    const { app, server, context, remote } = await setupTwoMachines({
      m1Capabilities: ['remote', AGENT_SWITCH_CAPABILITY],
      configureRemote: (s) => {
        s.handlers['chat.open'] = () => view('codex-a', undefined, 'a');
        s.handlers['chat.switchAgent'] = (params) => ({
          sessionId: (params as { targetSessionId: string }).targetSessionId,
        });
      },
    });
    const scope = app.scopes.get(M1)!;
    await scope.chats.open('codex-a');
    context.set(SCOPE_CONTEXT, scope);
    const chat = scope.chats.get('codex-a')!;
    chat.status = 'working';
    render(ChatHeader, { context, props: { chat } });
    await userEvent.click(screen.getByRole('button', { name: 'Switch agent' }));
    await userEvent.click(
      await screen.findByRole('button', {
        name: interrupt ? 'Interrupt and switch' : 'Wait for this turn',
      }),
    );
    if (!interrupt) {
      expect(remote.calls('chat.switchAgent')).toHaveLength(0);
      chat.status = 'idle';
    }
    await waitFor(() => expect(remote.calls('chat.switchAgent')).toHaveLength(1));
    expect(remote.calls('chat.switchAgent')[0]?.params).toMatchObject({
      sessionId: 'codex-a',
      interrupt,
    });
    expect(server.calls('chat.switchAgent')).toHaveLength(0);
  },
);
