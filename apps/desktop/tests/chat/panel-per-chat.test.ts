import { FILES_CAPABILITY, PROTOCOL_VERSION } from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import { ACTIVITY_KEY, FILES_KEY } from '../../src/lib/state/settings.svelte';
import { WORKSPACES_KEY } from '../../src/lib/state/workspaces.svelte';
import { PROJECT, serveFiles } from '../files/chat-harness';
import { resetFakes } from '../files/fake-editor';
import { LOCAL, here, machineInfo, setup, summary } from '../layout/harness';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('./fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('./fake-xterm'));

// Whole chats through the harness are slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

/** A side panel per chat (editor follow-ups spec §1): each chat view keeps its own. */

/**
 * Chats s1 and s2 side by side (s2 split off to the right, focused), both
 * loaded; with `split: false`, s1 to s3 as tabs of one group (s3 in front).
 */
const twoChats = async (o: { stored?: Record<string, unknown>; split?: boolean } = {}) => {
  document.body.removeAttribute('style');
  const env = await setup((server) => {
    server.handlers.hello = () => ({
      serviceVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: machineInfo(LOCAL, 'my-host', ['remote', FILES_CAPABILITY]),
    });
    server.handlers['uiState.get'] = (params: unknown) => ({
      value: o.stored?.[(params as { key: string }).key] ?? null,
    });
    server.handlers['chat.open'] = (params: unknown) => {
      const { sessionId } = params as { sessionId: string };
      return {
        summary: summary(sessionId, { status: 'idle', live: true }),
        header: {},
        items: [],
        hasMore: false,
        seq: 1,
        tasks: [
          {
            taskId: 'build',
            kind: 'shell',
            taskType: 'local_bash',
            description: 'Build',
            status: 'completed',
            startedAt: 1,
            endedAt: 2,
          },
        ],
      };
    };
    server.handlers['chat.commands'] = () => [];
    serveFiles(server, structuredClone(PROJECT));
  });
  await env.app.settings.restoreActivity();
  await env.app.workspaces.restore();
  env.app.tabs.openTab('s1');
  env.app.tabs.openTab('s2');
  if (o.split === false) env.app.tabs.openTab('s3');
  else env.app.tabs.splitTab('s2', 'right');
  render(ChatPane, { context: env.context });
  await waitFor(() => {
    expect(env.app.chats.get(o.split === false ? 's3' : 's1')?.loaded).toBe(true);
    expect(env.app.chats.get('s2')?.loaded ?? o.split === false).toBe(true);
  });
  return env;
};

/** Chat `sessionId`'s view. */
const view = (sessionId: string) =>
  screen
    .getAllByRole('tabpanel', { hidden: true })
    .find((p) => p.getAttribute('aria-labelledby') === `tab-${here(sessionId)}`)!;
const filesIn = (sessionId: string) =>
  within(view(sessionId)).queryByRole('region', { name: 'Files' });
const activityIn = (sessionId: string) =>
  within(view(sessionId)).queryByRole('region', { name: 'Activity' });
const button = (sessionId: string, name: 'Files panel' | 'Activity panel') =>
  within(view(sessionId)).getByRole('button', { name });

beforeEach(() => resetFakes());
afterEach(() => vi.useRealTimers());

describe('a side panel per chat', () => {
  it('Files opened in one chat stays closed in the other', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await twoChats();
    // Both show Activity at first (the default).
    expect(activityIn('s1')).toBeTruthy();
    expect(activityIn('s2')).toBeTruthy();
    await user.click(button('s1', 'Files panel'));
    await waitFor(() => expect(filesIn('s1')).toBeTruthy());
    expect(activityIn('s1')).toBeNull();
    expect(filesIn('s2')).toBeNull();
    expect(activityIn('s2')).toBeTruthy();
    expect(button('s2', 'Files panel').getAttribute('aria-pressed')).toBe('false');
  });

  it('one chat shows Activity while the other shows Files', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await twoChats();
    await user.click(button('s2', 'Files panel'));
    await waitFor(() => expect(filesIn('s2')).toBeTruthy());
    expect(activityIn('s1')).toBeTruthy();
    expect(activityIn('s2')).toBeNull();
    // Hiding Activity in s1 leaves s2's Files open.
    await user.click(button('s1', 'Activity panel'));
    await waitFor(() => expect(activityIn('s1')).toBeNull());
    expect(filesIn('s1')).toBeNull();
    expect(filesIn('s2')).toBeTruthy();
  });

  it('a chat with no choice takes the last one once, and is not linked to it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await twoChats();
    await user.click(button('s1', 'Files panel'));
    await waitFor(() => expect(filesIn('s1')).toBeTruthy());
    expect(app.settings.filesOpen).toBe(true);
    // A third chat opened in s2's group: it shows the last choice, Files.
    app.tabs.activate('s2');
    app.tabs.openTab('s3');
    await waitFor(() => expect(app.chats.get('s3')?.loaded).toBe(true));
    await waitFor(() => expect(filesIn('s3')).toBeTruthy());
    // s1 changing its mind later does not change s3.
    await user.click(button('s1', 'Activity panel'));
    await waitFor(() => expect(activityIn('s1')).toBeTruthy());
    expect(app.settings.activityOpen).toBe(true);
    expect(filesIn('s3')).toBeTruthy();
    expect(activityIn('s3')).toBeNull();
  });

  it('each chat keeps its panel after a reload', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const first = await twoChats();
    await user.click(button('s1', 'Files panel'));
    await waitFor(() => expect(filesIn('s1')).toBeTruthy());
    first.app.workspaces.flush();
    const saved = first.server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === WORKSPACES_KEY)
      .at(-1)!.params as { value: Record<string, unknown> };
    document.body.innerHTML = '';

    // The app starts again with what was stored; the last choice was Files.
    const stored = { [WORKSPACES_KEY]: saved.value, [FILES_KEY]: true, [ACTIVITY_KEY]: false };
    await twoChats({ stored });
    await waitFor(() => expect(filesIn('s1')).toBeTruthy());
    expect(activityIn('s2')).toBeTruthy();
    expect(filesIn('s2')).toBeNull();
  });

  it('Ctrl+Shift+E and Ctrl+. toggle the focused chat only', async () => {
    const { app } = await twoChats();
    expect(app.tabs.active).toBe(here('s2'));
    await fireEvent.keyDown(window, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(filesIn('s2')).toBeTruthy());
    expect(filesIn('s1')).toBeNull();
    expect(activityIn('s1')).toBeTruthy();
    await fireEvent.keyDown(window, { key: '.', code: 'Period', ctrlKey: true });
    await waitFor(() => expect(activityIn('s2')).toBeTruthy());
    expect(activityIn('s1')).toBeTruthy();
    await fireEvent.keyDown(window, { key: '.', code: 'Period', ctrlKey: true });
    await waitFor(() => expect(activityIn('s2')).toBeNull());
    expect(activityIn('s1')).toBeTruthy();
  });

  it('without splits, the panel is one setting for every chat, as before', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await twoChats({ split: false });
    const shown = async (id: string) => {
      app.tabs.activate(id);
      await waitFor(() => expect(app.chats.get(id)?.loaded).toBe(true));
      await waitFor(() => expect(view(id)).toBeTruthy());
    };
    // Each chat shown once, with Activity.
    for (const id of ['s1', 's2', 's3']) {
      await shown(id);
      expect(activityIn(id)).toBeTruthy();
    }
    // Closed in s3: closed in s1 and s2 too.
    await user.click(button('s3', 'Activity panel'));
    await waitFor(() => expect(activityIn('s3')).toBeNull());
    for (const id of ['s1', 's2']) {
      await shown(id);
      expect(activityIn(id)).toBeNull();
      expect(filesIn(id)).toBeNull();
    }
    // Files in s2: Files in s1 too.
    await user.click(button('s2', 'Files panel'));
    await waitFor(() => expect(filesIn('s2')).toBeTruthy());
    await shown('s1');
    await waitFor(() => expect(filesIn('s1')).toBeTruthy());
  });
});
