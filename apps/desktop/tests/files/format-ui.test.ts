/**
 * Format on save in a file tab and in Settings: Ctrl+S formats then saves,
 * Shift+Alt+F formats, Ctrl+K S saves without formatting (Ctrl+K and anything
 * else opens the quick switcher), a failure saves with a quiet note, and the
 * "Format files on save" setting.
 */
import {
  FILES_CAPABILITY,
  FILES_ERRORS,
  FILES_FORMAT_CAPABILITY,
  settingsDefaults,
} from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { showCategory } from '../settings/category';
import { FORMAT_ON_SAVE_KEY } from '../../src/lib/state/settings.svelte';
import { setup } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { openFile, openPanel, renderChat, typeInto } from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());
afterEach(() => vi.useRealTimers());

const FORMATS = ['remote', FILES_CAPABILITY, FILES_FORMAT_CAPABILITY];

/** A chat whose machine formats by upper-casing (or as `format` says). */
const chat = async (o: { capabilities?: string[]; format?: (p: unknown) => unknown } = {}) => {
  const env = await renderChat({ capabilities: o.capabilities ?? FORMATS });
  env.server.handlers['files.format'] =
    o.format ??
    ((p: unknown) => ({
      content: (p as { content: string }).content.toUpperCase(),
      tools: ['prettier'],
    }));
  return env;
};

const key = (el: Element, init: KeyboardEventInit) =>
  fireEvent.keyDown(el, { bubbles: true, ...init });

describe('format on save in a file tab', () => {
  it('Ctrl+S formats, shows the result in the editor, then saves it with the version', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, project } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'export const b = 2;\n');
    await key(ed.textarea, { key: 's', code: 'KeyS', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.format')[0]!.params).toMatchObject({
      path: 'src/a.ts',
      content: 'export const b = 2;\n',
      eol: 'lf',
    });
    expect(ed.replaced).toEqual(['EXPORT CONST B = 2;\n']);
    expect(ed.textarea.value).toBe('EXPORT CONST B = 2;\n');
    expect(server.calls('files.write')[0]!.params).toMatchObject({
      content: 'EXPORT CONST B = 2;\n',
      version: 'v0',
    });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'a.ts' })).toBeTruthy());
    expect(project.files['src/a.ts']).toBe('EXPORT CONST B = 2;\n');
  });

  it('a format failure saves unformatted and says why, quietly; Dismiss hides it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, project } = await chat({
      format: () => {
        throw new RpcFail(FILES_ERRORS.formatFailed, 'prettier: src/a.ts: SyntaxError (1:12)');
      },
    });
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'const a = (');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(project.files['src/a.ts']).toBe('const a = (');
    const note = (
      await screen.findByText('Saved without formatting: prettier: src/a.ts: SyntaxError (1:12)')
    ).closest('[role="status"]') as HTMLElement;
    expect(note).toBeTruthy();
    expect(screen.queryByText(/Not saved/)).toBeNull();
    await user.click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Saved without formatting/)).toBeNull();
  });

  it('Ctrl+K S saves once without formatting; the quick switcher stays shut', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, project, app } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'mine\n');
    await key(ed.textarea, { key: 'k', code: 'KeyK', ctrlKey: true });
    await key(ed.textarea, { key: 's', code: 'KeyS' });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.format')).toHaveLength(0);
    expect(project.files['src/a.ts']).toBe('mine\n');
    expect(app.interaction.switcherOpen).toBe(false);
  });

  it('Ctrl+K then another key, or nothing for a second, opens the quick switcher', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await key(ed.textarea, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(app.interaction.switcherOpen).toBe(false);
    await key(ed.textarea, { key: 'p', code: 'KeyP' });
    expect(app.interaction.switcherOpen).toBe(true);
    // The letter goes on to the switcher's search.
    expect(app.interaction.switcherSeed).toBe('p');
    app.interaction.switcherSeed = '';

    app.interaction.switcherOpen = false;
    vi.useFakeTimers();
    await key(ed.textarea, { key: 'k', code: 'KeyK', ctrlKey: true });
    vi.advanceTimersByTime(1000);
    expect(app.interaction.switcherOpen).toBe(true);
  });

  it('Shift+Alt+F formats without saving', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, workspace } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await key(ed.textarea, { key: 'Ï', code: 'KeyF', shiftKey: true, altKey: true });
    await waitFor(() => expect(ed.replaced).toEqual(['EXPORT CONST A = 1;\n']));
    expect(server.calls('files.write')).toHaveLength(0);
    expect(workspace.dirty('file:src/a.ts')).toBe(true);
  });

  it('a machine without files-format saves without formatting, and says nothing', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, project } = await chat({ capabilities: ['remote', FILES_CAPABILITY] });
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'mine\n');
    await key(ed.textarea, { key: 's', code: 'KeyS', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.format')).toHaveLength(0);
    expect(project.files['src/a.ts']).toBe('mine\n');
    expect(screen.queryByText(/formatting/i)).toBeNull();
  });

  it('"Format files on save" off: Save writes the text as typed', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, app } = await chat();
    app.settings.setFormatOnSave(false);
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'mine\n');
    await key(ed.textarea, { key: 's', code: 'KeyS', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.format')).toHaveLength(0);
  });
});

describe('the "Format files on save" setting', () => {
  it('is on by default, remembered on this device, and comes back on load', async () => {
    const env = await setup((server) => {
      server.handlers['settings.get'] = () => settingsDefaults;
    });
    await env.app.settings.load();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(dialog, 'Editor');
    const toggle = within(dialog).getByLabelText(/^format files on save$/i) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(within(dialog).getByText(/Ctrl\+K S saves once without formatting/)).toBeTruthy();
    await userEvent.click(toggle);
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.app.settings.formatOnSave).toBe(false));
    expect(
      env.server
        .calls('uiState.set')
        .find((c) => (c.params as { key: string }).key === FORMAT_ON_SAVE_KEY)?.params,
    ).toEqual({ key: FORMAT_ON_SAVE_KEY, value: false });

    const again = await setup((server) => {
      server.handlers['uiState.get'] = (p) => ({
        value: (p as { key: string }).key === FORMAT_ON_SAVE_KEY ? false : null,
      });
    });
    await again.app.settings.restoreActivity();
    expect(again.app.settings.formatOnSave).toBe(false);
  });
});
