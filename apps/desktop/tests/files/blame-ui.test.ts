/**
 * Blame in a file tab: the chat's machine blames the file (`files.blame`)
 * and the editor gets it; the Blame toggle shows the gutter and is
 * remembered for the whole app; "Show blame on the current line" in
 * Settings; a machine without `files-blame` (or a file without blame) shows
 * nothing, and the toggle says why.
 */
import {
  FILES_BLAME_CAPABILITY,
  FILES_CAPABILITY,
  settingsDefaults,
  type FileBlame,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { showCategory } from '../settings/category';
import { BLAME_GUTTER_KEY, BLAME_INLINE_KEY } from '../../src/lib/state/settings.svelte';
import { setup } from '../layout/harness';
import { openFile, openPanel, renderChat, typeInto } from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

const BLAMES = ['remote', FILES_CAPABILITY, FILES_BLAME_CAPABILITY];
const ANA = 'a'.repeat(40);
const BLAME: FileBlame = {
  version: 'v0',
  lines: [{ commit: ANA }],
  commits: {
    [ANA]: {
      author: 'Ana Wobble',
      authorMail: 'ana@example.com',
      time: Date.UTC(2026, 10, 1),
      summary: 'Add a',
      message: 'Add a',
    },
  },
};

const chat = async (o: { capabilities?: string[]; blame?: () => FileBlame } = {}) => {
  const env = await renderChat({ capabilities: o.capabilities ?? BLAMES });
  // The fake service's versions count saves: blame says the version on disk now.
  env.server.handlers['files.blame'] =
    o.blame ?? (() => ({ ...BLAME, version: `v${env.server.calls('files.write').length}` }));
  return env;
};

const uiStateSet = (env: Awaited<ReturnType<typeof chat>>, key: string) =>
  env.server
    .calls('uiState.set')
    .map((c) => c.params as { key: string; value: unknown })
    .filter((p) => p.key === key);

describe('blame in a file tab', () => {
  it("the chat's machine blames the file, and the editor gets it with the saved text", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await waitFor(() => expect(ed.blame).toEqual({ data: BLAME, base: 'export const a = 1;\n' }));
    expect(server.calls('files.blame')[0]!.params).toEqual({ sessionId: 's1', path: 'src/a.ts' });
    expect(ed.blameInline).toBe(true);
    expect(ed.blameGutter).toBe(false);
  });

  it('saving blames the file again', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await waitFor(() => expect(server.calls('files.blame')).toHaveLength(1));
    typeInto(ed.textarea, 'mine\n');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.calls('files.blame')).toHaveLength(2));
    await waitFor(() => expect(ed.blame?.base).toBe('mine\n'));
  });

  it('the Blame toggle shows the gutter, and is remembered for the whole app', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const env = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await waitFor(() => expect(ed.blame).not.toBeNull());
    const toggle = screen.getByRole('button', { name: 'Blame' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await user.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(ed.blameGutter).toBe(true);
    expect(env.app.settings.blameGutter).toBe(true);
    expect(uiStateSet(env, BLAME_GUTTER_KEY)).toEqual([{ key: BLAME_GUTTER_KEY, value: true }]);
  });

  it('"Show blame on the current line" off: the editor shows no inline text', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await chat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    app.settings.setBlameInline(false);
    await waitFor(() => expect(ed.blameInline).toBe(false));
  });

  it('a machine without files-blame: no blame asked, and the toggle says why', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, app } = await chat({ capabilities: ['remote', FILES_CAPABILITY] });
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    const toggle = screen.getByRole('button', { name: /^Update Threadgarden on .+ for blame$/ });
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
    await user.click(toggle);
    expect(app.settings.blameGutter).toBe(false);
    expect(ed.blameGutter).toBe(false);
    expect(server.calls('files.blame')).toHaveLength(0);
    expect(ed.blame).toBeNull();
  });

  it('a file without blame: the toggle says why', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await chat({ blame: () => ({ version: 'v0', lines: [], commits: {}, noBlame: 'untracked' }) });
    await openPanel(user);
    await openFile(user, 'src/a.ts');
    const toggle = await screen.findByRole('button', {
      name: "No blame: git doesn't track this file",
    });
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('blame kept up to date', () => {
  it('a turn that ends asks again: a file Claude just committed gets its blame', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    let committed = false;
    const { server } = await chat({
      blame: () =>
        committed ? BLAME : { version: 'v0', lines: [], commits: {}, noBlame: 'untracked' },
    });
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await screen.findByRole('button', { name: "No blame: git doesn't track this file" });
    const asked = server.calls('files.blame').length;
    committed = true;
    server.push('chat.status', { sessionId: 's1', seq: 2, status: 'working' });
    await new Promise((r) => setTimeout(r, 20));
    server.push('chat.status', { sessionId: 's1', seq: 3, status: 'idle' });
    await waitFor(() => expect(server.calls('files.blame').length).toBeGreaterThan(asked));
    await waitFor(() => expect(ed.blame?.data).toEqual(BLAME));
    expect(screen.getByRole('button', { name: 'Blame' })).toBeTruthy();
  });

  it("the chat's changes asked again (Refresh) ask for blame again", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await chat();
    await openPanel(user);
    await openFile(user, 'src/a.ts');
    await waitFor(() => expect(server.calls('files.blame').length).toBeGreaterThan(0));
    const asked = server.calls('files.blame').length;
    await user.click(screen.getByRole('button', { name: 'Refresh files' }));
    await waitFor(() => expect(server.calls('files.blame').length).toBe(asked + 1));
  });

  it('the window getting the focus back asks again', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await chat();
    await openPanel(user);
    await openFile(user, 'src/a.ts');
    await waitFor(() => expect(server.calls('files.blame').length).toBeGreaterThan(0));
    const asked = server.calls('files.blame').length;
    window.dispatchEvent(new FocusEvent('focus'));
    await waitFor(() => expect(server.calls('files.blame').length).toBe(asked + 1));
  });

  it('an answer about another version of the file than the one read is dropped', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await chat({ blame: () => ({ ...BLAME, version: 'v7' }) });
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');
    await waitFor(() => expect(server.calls('files.blame').length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    expect(ed.blame).toBeNull();
  });
});

describe('the "Show blame on the current line" setting', () => {
  it('is on by default, remembered on this device, and comes back on load', async () => {
    const env = await setup((server) => {
      server.handlers['settings.get'] = () => settingsDefaults;
    });
    await env.app.settings.load();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(dialog, 'Editor');
    const box = within(dialog).getByLabelText(
      /^show blame on the current line$/i,
    ) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await userEvent.click(box);
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.app.settings.blameInline).toBe(false));
    expect(
      env.server
        .calls('uiState.set')
        .find((c) => (c.params as { key: string }).key === BLAME_INLINE_KEY)?.params,
    ).toEqual({ key: BLAME_INLINE_KEY, value: false });

    const again = await setup((server) => {
      server.handlers['uiState.get'] = (p) => ({
        value: [BLAME_INLINE_KEY, BLAME_GUTTER_KEY].includes((p as { key: string }).key)
          ? (p as { key: string }).key === BLAME_GUTTER_KEY
          : null,
      });
    });
    await again.app.settings.restoreActivity();
    expect(again.app.settings.blameInline).toBe(false);
    expect(again.app.settings.blameGutter).toBe(true);
  });
});
