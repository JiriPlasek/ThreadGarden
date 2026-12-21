import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FILES_CAPABILITY, TODO_TOOLS_CAPABILITY } from '@threadgarden/protocol';
import { TASKS_KEY } from '../../src/lib/state/settings.svelte';
import { renderChat, SID } from '../files/chat-harness';
import { tool } from './fixtures';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

const PLAN = [
  tool(
    'c1',
    'TaskCreate',
    { subject: 'SM1 Spec' },
    { resultText: 'Task #1 created successfully: SM1 Spec' },
  ),
  tool(
    'c2',
    'TaskCreate',
    { subject: 'SM2 Build' },
    { resultText: 'Task #2 created successfully: SM2 Build' },
  ),
  tool(
    'c3',
    'TaskCreate',
    { subject: 'SM3 Ship' },
    { resultText: 'Task #3 created successfully: SM3 Ship' },
  ),
  tool(
    'u1',
    'TaskUpdate',
    { taskId: '1', status: 'completed' },
    { resultText: 'Updated task #1 status' },
  ),
  tool(
    'u2',
    'TaskUpdate',
    { taskId: '2', status: 'in_progress' },
    { resultText: 'Updated task #2 status' },
  ),
];

const panel = () => screen.queryByRole('region', { name: 'Tasks' });
const findButton = () => screen.findByRole('button', { name: 'Tasks panel' });
const ctrlShiftT = () =>
  fireEvent.keyDown(window, { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });

describe('the Tasks panel in a chat', () => {
  it('the header button counts what is left, and shows the list in the side panel', async () => {
    const { workspace, app } = await renderChat({ items: PLAN });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const icon = await findButton();
    expect(icon.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+T');
    expect(icon.querySelector('[data-tasks-left]')?.textContent).toBe('2');
    await user.click(icon);
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull();
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    expect(icon.querySelector('[data-tasks-left]')).toBeNull();
    expect(workspace.panel).toBe('tasks');
    expect(app.settings.lastPanel).toBe('tasks');
    expect(within(panel()!).getByText('1/3 done')).toBeTruthy();
    // The list lives in the panel only: nothing above the composer.
    expect(screen.getAllByRole('list', { name: 'Task list' })).toHaveLength(1);

    await user.click(within(panel()!).getByRole('button', { name: 'Hide tasks' }));
    await waitFor(() => expect(panel()).toBeNull());
    expect(workspace.panel).toBeNull();
  });

  it('Ctrl+Shift+T toggles it, remembered', async () => {
    const { server, workspace } = await renderChat({ items: PLAN });
    await findButton();
    await ctrlShiftT();
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(workspace.panel).toBe('tasks');
    const saved = server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === TASKS_KEY);
    expect(saved.at(-1)!.params).toEqual({ key: TASKS_KEY, value: true });
    await ctrlShiftT();
    await waitFor(() => expect(panel()).toBeNull());
  });

  it('the ⋯ menu shows it too, and a chat without a list says so', async () => {
    await renderChat();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const trigger = screen.getByRole('button', { name: 'Chat state' });
    trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: /Show tasks/ }));
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(within(panel()!).getByText('No tasks yet.')).toBeTruthy();
  });

  it("offers to turn Claude Code's to-do tools on where the session has none", async () => {
    const { server, app } = await renderChat({
      capabilities: ['remote', FILES_CAPABILITY, TODO_TOOLS_CAPABILITY],
    });
    server.handlers['settings.set'] = (p: unknown) => p;
    const chat = app.chats.get(SID)!;
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await findButton());
    await waitFor(() => expect(panel()).toBeTruthy());
    // Not known yet (no session started here): nothing offered.
    expect(within(panel()!).queryByRole('button', { name: 'Turn on' })).toBeNull();
    chat.header = { todoTool: 'none' };
    await user.click(await within(panel()!).findByRole('button', { name: 'Turn on' }));
    await waitFor(() =>
      expect(server.calls('settings.set').at(-1)?.params).toEqual({ claudeTodoTools: true }),
    );
    expect(within(panel()!).getByText(/Turned on/)).toBeTruthy();
    // Through This PC's settings, so Settings → Agents shows it on without a reload.
    expect(app.settings.value.claudeTodoTools).toBe(true);
  });

  it('offers nothing on a machine that cannot turn them on, or where they are on', async () => {
    const { app } = await renderChat();
    const chat = app.chats.get(SID)!;
    chat.header = { todoTool: 'none' };
    await userEvent.setup({ pointerEventsCheck: 0 }).click(await findButton());
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(within(panel()!).queryByRole('button', { name: 'Turn on' })).toBeNull();
  });

  it('the keyboard help lists the panel key, which no other shortcut uses', async () => {
    const { SHORTCUTS, formatShortcut } = await import('../../src/lib/shortcuts');
    const toggle = SHORTCUTS.find((s) => s.id === 'tasks-toggle')!;
    expect(toggle.combos.map((c) => formatShortcut(c, 'other'))).toEqual(['Ctrl+Shift+T']);
    const same = SHORTCUTS.filter((s) =>
      s.combos.some((c) => formatShortcut(c, 'other') === 'Ctrl+Shift+T'),
    );
    expect(same.map((s) => s.id)).toEqual(['tasks-toggle']);
  });
});
