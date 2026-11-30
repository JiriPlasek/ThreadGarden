import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { CONTINUATION_CAPABILITY, PROTOCOL_VERSION } from '@threadgarden/protocol';
import { expect, it } from 'vitest';
import ChatHeader from '../../src/lib/components/chat/ChatHeader.svelte';
import { LOCAL, M1, machineInfo, setup, setupTwoMachines, summary } from '../layout/harness';
import { SCOPE_CONTEXT } from '../../src/lib/state/context';
import { RpcFail, type FakeServer } from '../service/fake-ws';

const menu = async (name: string | RegExp) => {
  const button = screen.getByRole('button', { name: 'Chat state' });
  button.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
  await userEvent.click(button);
  return screen.findByRole('menuitem', { name });
};

/** This PC's service offers continuation (protocol 15), and Codex unless `codex` is false. */
const offering = (s: FakeServer, codex = true): void => {
  s.handlers.hello = () => ({
    serviceVersion: '0.1.0',
    protocolVersion: PROTOCOL_VERSION,
    machine: machineInfo(LOCAL, 'my-host', ['remote', CONTINUATION_CAPABILITY]),
  });
  s.handlers['chat.models'] = () => [
    { value: 'default', displayName: 'Default', description: '', isDefault: true },
    ...(codex
      ? [{ value: 'codex:default', displayName: 'Codex default', description: '', isDefault: true }]
      : []),
  ];
};

it('confirms a Codex continuation, keeps the old tab and opens the new chat with a backlink', async () => {
  const { app, server, context } = await setup((s) => {
    offering(s);
    s.handlers['chat.continue'] = (params) => ({
      sessionId: (params as { targetSessionId: string }).targetSessionId,
    });
  });
  await app.chats.open('a');
  app.tabs.openTab({ machineId: LOCAL, sessionId: 'a' });
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  await userEvent.click(await menu('Continue in Codex…'));
  expect(server.calls('chat.continue')).toHaveLength(0);
  await userEvent.click(await screen.findByRole('button', { name: 'Continue in Codex' }));
  await waitFor(() => expect(server.calls('chat.continue')).toHaveLength(1));
  const request = server.calls('chat.continue')[0]!.params as {
    sessionId: string;
    targetSessionId: string;
    stopSource: boolean;
  };
  expect(request.sessionId).toBe('a');
  expect(request.stopSource).toBe(true);
  expect(request.targetSessionId).toMatch(/^codex-/);
  await waitFor(() => expect(app.tabs.active).toBe(LOCAL + '/' + request.targetSessionId));
  expect(app.tabs.open).toContain(LOCAL + '/a');
  expect(app.chats.get('a')!.continuationLinks.to).toContain(request.targetSessionId);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('says plainly what goes to the other provider before anything happens', async () => {
  const { app, context } = await setup((s) => offering(s));
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  await userEvent.click(await menu('Continue in Codex…'));
  const dialog = await screen.findByRole('alertdialog');
  const text = dialog.textContent ?? '';
  expect(text).toContain("sent to Codex's provider");
  expect(text).toContain("The chat's title and folder path");
  expect(text).toContain("subagents' too");
  expect(text).toContain('task lists and notes, trimmed to their first and last lines');
  expect(text).toContain('Messages still waiting to be sent, as pending instructions');
  expect(text).toContain('the oldest turns are left out');
  expect(text).toContain('Images and thinking are not copied');
  expect(text).toContain("file is deleted after Codex's first good turn");
});

it('uses the opposite action for a Codex source and routes it to that machine', async () => {
  const id = 'codex-source';
  const { app, server, remote, context } = await setupTwoMachines({
    m1Capabilities: ['remote', CONTINUATION_CAPABILITY],
    configureRemote: (s) => {
      s.handlers['chat.open'] = () => ({
        summary: summary(id),
        header: {},
        items: [],
        tasks: [],
        hasMore: false,
        seq: 0,
      });
      s.handlers['chat.continue'] = (params) => ({
        sessionId: (params as { targetSessionId: string }).targetSessionId,
      });
    },
  });
  const scope = app.scopes.get(M1)!;
  await scope.chats.open(id);
  context.set(SCOPE_CONTEXT, scope);
  render(ChatHeader, { context, props: { chat: scope.chats.get(id)! } });
  await userEvent.click(await menu('Continue in Claude…'));
  await userEvent.click(await screen.findByRole('button', { name: 'Continue in Claude' }));
  await waitFor(() => expect(remote.calls('chat.continue')).toHaveLength(1));
  const params = remote.calls('chat.continue')[0]!.params as { targetSessionId: string };
  expect(params.targetSessionId).not.toMatch(/^codex-/);
  expect(server.calls('chat.continue')).toHaveLength(0);
  await waitFor(() => expect(app.tabs.active).toBe(M1 + '/' + params.targetSessionId));
});

it('keeps the confirmation open on failure and reuses the target id on retry', async () => {
  let fail = true;
  const { app, server, context } = await setup((s) => {
    offering(s);
    s.handlers['chat.continue'] = (params) => {
      if (fail) throw new RpcFail('TASKS_RUNNING', 'Stop the background tasks first');
      return { sessionId: (params as { targetSessionId: string }).targetSessionId };
    };
  });
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  await userEvent.click(await menu('Continue in Codex…'));
  await userEvent.click(await screen.findByRole('button', { name: 'Continue in Codex' }));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Stop the background tasks first',
  );
  fail = false;
  await userEvent.click(screen.getByRole('button', { name: 'Continue in Codex' }));
  await waitFor(() => expect(server.calls('chat.continue')).toHaveLength(2));
  expect(server.calls('chat.continue')[1]!.params).toEqual(
    server.calls('chat.continue')[0]!.params,
  );
});

it('hides continuation on read-only copies', async () => {
  const { app, context } = await setup((s) => offering(s));
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')!, readOnly: true } });
  await menu(/^Rename/);
  expect(screen.queryByRole('menuitem', { name: /Continue in/ })).toBeNull();
});

it("isn't offered by a service without the continuation capability", async () => {
  const { app, context } = await setup();
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  await menu(/^Rename/);
  expect(screen.queryByRole('menuitem', { name: /Continue in/ })).toBeNull();
});

it('shows Continue in Codex disabled, with the reason, where Codex is not installed', async () => {
  const { app, server, context } = await setup((s) => offering(s, false));
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  const item = await menu('Continue in Codex…');
  await waitFor(() => expect(item.getAttribute('aria-disabled')).toBe('true'));
  expect(screen.getByText(/Install the Codex CLI and run codex login/)).toBeTruthy();
  expect(server.calls('chat.models')[0]!.params).toEqual({ cwd: summary('a').cwd });
  await userEvent.click(item);
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('updates the links when a continuation starts elsewhere, and opens a linked chat', async () => {
  const { app, server, context } = await setup((s) => offering(s));
  await app.chats.open('a');
  const chat = app.chats.get('a')!;
  render(ChatHeader, { context, props: { chat } });
  expect(screen.queryByRole('button', { name: /Continued/ })).toBeNull();
  server.push('chat.continuation', {
    sessionId: 'a',
    links: { from: 'codex-earlier', to: ['codex-later'] },
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Continued in Codex' }));
  expect(app.tabs.active).toBe(LOCAL + '/codex-later');
  await userEvent.click(screen.getByRole('button', { name: 'Continued from Codex' }));
  expect(app.tabs.active).toBe(LOCAL + '/codex-earlier');
  // Another chat's links leave this one alone.
  server.push('chat.continuation', { sessionId: 'b', links: { to: ['x'] } });
  expect(chat.continuationLinks.to).toEqual(['codex-later']);
});

it('reuses the same target after a lost answer, even from a reopened dialog', async () => {
  let fail = true;
  const { app, server, context } = await setup((s) => {
    offering(s);
    s.handlers['chat.continue'] = (params) => {
      if (fail) throw new RpcFail('UNAVAILABLE', 'The connection dropped');
      return { sessionId: (params as { targetSessionId: string }).targetSessionId };
    };
  });
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  await userEvent.click(await menu('Continue in Codex…'));
  await userEvent.click(await screen.findByRole('button', { name: 'Continue in Codex' }));
  await screen.findByRole('alert');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  fail = false;
  await userEvent.click(await menu('Continue in Codex…'));
  await userEvent.click(await screen.findByRole('button', { name: 'Continue in Codex' }));
  await waitFor(() => expect(server.calls('chat.continue')).toHaveLength(2));
  const [first, second] = server
    .calls('chat.continue')
    .map((c) => (c.params as { targetSessionId: string }).targetSessionId);
  expect(second).toBe(first);
});

it('offers no second continuation once a chat has one, only its link', async () => {
  const { app, server, context } = await setup((s) => offering(s));
  await app.chats.open('a');
  render(ChatHeader, { context, props: { chat: app.chats.get('a')! } });
  server.push('chat.continuation', { sessionId: 'a', links: { to: ['codex-next'] } });
  await screen.findByRole('button', { name: 'Continued in Codex' });
  await menu(/^Rename/);
  expect(screen.queryByRole('menuitem', { name: /Continue in/ })).toBeNull();
});
