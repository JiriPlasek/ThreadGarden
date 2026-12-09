import {
  FILES_CAPABILITY,
  PROCESSES_CAPABILITY,
  type ProcessList,
  type ProcessRun,
} from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PROCESSES_KEY } from '../../src/lib/state/settings.svelte';
import { renderChat } from '../files/chat-harness';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

const DEV = { kind: 'script', file: 'package.json', name: 'dev' } as const;

const devRun = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: 'r1',
  key: 'k-dev',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/work/alpha',
  entry: DEV,
  cols: 80,
  rows: 24,
  startedAt: Date.now(),
  state: 'running',
  ...over,
});

const EMPTY: ProcessList = { entries: [], notes: [], runs: [] };
const WITH_DEV: ProcessList = {
  ...EMPTY,
  entries: [
    { kind: 'script', source: 'npm', file: 'package.json', name: 'dev', command: 'pnpm run dev' },
  ],
};

const panel = () => screen.queryByRole('region', { name: 'Processes' });
const button = () => screen.queryByRole('button', { name: /^Processes panel/ });
/** The header's button, once it shows. */
const findButton = () =>
  waitFor(() => {
    const b = button();
    if (!b) throw new Error('No Processes button');
    return b;
  });
const ctrlShiftJ = () =>
  fireEvent.keyDown(window, { key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true });

const start = async (
  o: { list?: ProcessList; runs?: ProcessRun[]; capabilities?: string[] } = {},
) => {
  let list = o.list ?? WITH_DEV;
  let runs = o.runs ?? [];
  const env = await renderChat({
    capabilities: o.capabilities ?? ['remote', FILES_CAPABILITY, PROCESSES_CAPABILITY],
  });
  env.server.handlers['processes.list'] = () => list;
  env.server.handlers['processes.all'] = () => ({ runs });
  env.server.handlers['processes.start'] = () => devRun();
  env.server.handlers['processes.get'] = () => ({ run: devRun(), output: '', offset: 0 });
  env.server.handlers['processes.unwatch'] = () => ({});
  env.server.handlers['processes.resize'] = () => ({});
  // The handlers are there now: what the chat asked before is asked again.
  env.server.push('processes.changed', {});
  return {
    ...env,
    user: userEvent.setup({ pointerEventsCheck: 0 }),
    setList: (l: ProcessList) => (list = l),
    setRuns: (r: ProcessRun[]) => (runs = r),
  };
};

describe('the Processes panel in a chat', () => {
  it('the header button shows when the folder has something to run, and toggles the panel', async () => {
    const { user, workspace, app } = await start();
    const icon = await findButton();
    expect(icon.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+J');
    await user.click(icon);
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull();
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    expect(workspace.panel).toBe('processes');
    expect(app.settings.lastPanel).toBe('processes');
    await waitFor(() =>
      expect(within(panel()!).getByRole('button', { name: 'Run dev' })).toBeTruthy(),
    );

    await user.click(within(panel()!).getByRole('button', { name: 'Hide processes' }));
    await waitFor(() => expect(panel()).toBeNull());
    expect(workspace.panel).toBeNull();
  });

  it('no button when there is nothing to run; the ⋯ menu still shows processes', async () => {
    const { user } = await start({ list: EMPTY });
    await new Promise((r) => setTimeout(r, 30));
    expect(button()).toBeNull();
    const trigger = screen.getByRole('button', { name: 'Chat state' });
    trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: /Show processes/ }));
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(within(panel()!).getByRole('button', { name: '+ Add command' })).toBeTruthy();
  });

  it('Ctrl+Shift+J toggles it, remembered', async () => {
    const { server, workspace } = await start();
    await ctrlShiftJ();
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(workspace.panel).toBe('processes');
    const saved = server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === PROCESSES_KEY);
    expect(saved.at(-1)!.params).toEqual({ key: PROCESSES_KEY, value: true });
    await ctrlShiftJ();
    await waitFor(() => expect(panel()).toBeNull());
  });

  it('▶ opens the run as a tab', async () => {
    const { user, workspace } = await start();
    await user.click(await findButton());
    await user.click(await within(panel()!).findByRole('button', { name: 'Run dev' }));
    await waitFor(() => expect(workspace.active).toBe('process:k-dev'));
  });

  it('a dot on the button while a run of this folder runs and the panel is hidden', async () => {
    const { user, setRuns, setList, server } = await start();
    const icon = await findButton();
    expect(icon.querySelector('[data-running-dot]')).toBeNull();
    setRuns([devRun()]);
    setList({ ...WITH_DEV, runs: [{ ...devRun(), folder: '' }] });
    server.push('process.run', devRun());
    await waitFor(() => expect(icon.querySelector('[data-running-dot]')).toBeTruthy());
    await user.click(icon);
    await waitFor(() => expect(panel()).toBeTruthy());
    expect(icon.querySelector('[data-running-dot]')).toBeNull();
  });

  it('on an old machine the button is off with the update line, and the key does nothing', async () => {
    await start({ capabilities: ['remote', FILES_CAPABILITY] });
    const icon = await findButton();
    expect(icon.getAttribute('aria-label')).toMatch(
      /^Processes panel\. Update Threadgarden on .+ for Processes\.$/,
    );
    expect(icon.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(icon);
    await ctrlShiftJ();
    await new Promise((r) => setTimeout(r, 20));
    expect(panel()).toBeNull();
  });

  it('the keyboard help lists the panel key, which no other shortcut uses', async () => {
    const { SHORTCUTS, formatShortcut } = await import('../../src/lib/shortcuts');
    const toggle = SHORTCUTS.find((s) => s.id === 'processes-toggle')!;
    expect(toggle.combos.map((c) => formatShortcut(c, 'other'))).toEqual(['Ctrl+Shift+J']);
    expect(toggle.combos.map((c) => formatShortcut(c, 'mac'))).toEqual(['⇧⌘J']);
    const same = SHORTCUTS.filter((s) =>
      s.combos.some((c) => formatShortcut(c, 'other') === 'Ctrl+Shift+J'),
    );
    expect(same.map((s) => s.id)).toEqual(['processes-toggle']);
  });
});
