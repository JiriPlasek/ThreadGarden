import { settingsDefaults, type Settings } from '@threadgarden/protocol';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import KeyboardShortcutsDialog from '../../src/lib/components/KeyboardShortcutsDialog.svelte';
import QuickSwitcher from '../../src/lib/components/QuickSwitcher.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { showCategory } from '../settings/category';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { renderChat } from '../interaction/helpers';
import { setup } from '../layout/harness';

const dialogName = /keyboard shortcuts/i;
const findDialog = () => screen.findByRole('dialog', { name: dialogName });
const noDialog = () => expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull();

const withSettings = async (initial: Partial<Settings> = {}) => {
  let current: Settings = { ...settingsDefaults, ...initial };
  const env = await setup((server) => {
    server.handlers['settings.get'] = () => current;
    server.handlers['settings.set'] = (p) =>
      (current = { ...current, ...(p as Partial<Settings>) });
  });
  await env.app.settings.load();
  return env;
};

describe('keyboard shortcuts dialog', () => {
  it('Ctrl+/ opens it with every group, and toggles it closed', async () => {
    const { context } = await withSettings();
    render(KeyboardShortcutsDialog, { context });
    noDialog();
    await userEvent.keyboard('{Control>}/{/Control}');
    const dialog = await findDialog();
    for (const group of ['Global', 'Tabs', 'Chat list', 'Composer', 'Pickers', 'Interface']) {
      expect(within(dialog).getByRole('heading', { name: group })).toBeTruthy();
    }
    expect(within(dialog).getAllByText('Ctrl+K').length).toBeGreaterThan(0);
    expect(within(dialog).getByText(/open the quick switcher/i)).toBeTruthy();
    await userEvent.keyboard('{Control>}/{/Control}');
    await waitFor(noDialog);
  });

  it('shows the send keys of the current "Enter sends" setting', async () => {
    const env = await withSettings({ enterToSend: false });
    render(KeyboardShortcutsDialog, { context: env.context });
    env.app.interaction.shortcutsOpen = true;
    const dialog = await findDialog();
    const send = within(dialog).getByText('Send the message (queued while Claude works)');
    const row = send.closest('tr')!;
    expect(row.textContent).toContain('Ctrl+Enter');
  });

  it("lists the editor's VS Code keys, with macOS's own on a Mac", async () => {
    const env = await withSettings();
    render(KeyboardShortcutsDialog, { context: env.context });
    env.app.interaction.shortcutsOpen = true;
    const dialog = await findDialog();
    expect(within(dialog).getByRole('heading', { name: 'Editor' })).toBeTruthy();
    const keysOf = (text: string) => within(dialog).getByText(text).closest('tr')!.textContent;
    expect(keysOf('Comment or uncomment the line (or the selected lines)')).toContain('Ctrl+/');
    expect(keysOf('Replace in the file')).toContain('Ctrl+H');
    expect(keysOf("Open a file of the chat's folder by name (quick open)")).toContain('Ctrl+P');
    cleanup();

    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      render(KeyboardShortcutsDialog, { context: env.context });
      const mac = await findDialog();
      expect(within(mac).getByText('Replace in the file').closest('tr')!.textContent).toContain(
        '⌥⌘F',
      );
    } finally {
      platform.mockRestore();
    }
  });

  it("names the editor's keys as the keyboard layout types them", async () => {
    const layout = new Map([['Slash', '-']]);
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: { getLayoutMap: () => Promise.resolve(layout) },
    });
    try {
      const env = await withSettings();
      render(KeyboardShortcutsDialog, { context: env.context });
      env.app.interaction.shortcutsOpen = true;
      const dialog = await findDialog();
      const keysOf = (text: string) => within(dialog).getByText(text).closest('tr')!.textContent;
      await waitFor(() =>
        expect(keysOf('Comment or uncomment the line (or the selected lines)')).toContain('Ctrl+-'),
      );
      // The app's own keys go by the character, as their handlers do.
      expect(keysOf('Show keyboard shortcuts')).toContain('Ctrl+/');
    } finally {
      Reflect.deleteProperty(navigator, 'keyboard');
    }
  });

  it('on Windows names the comment key as VS Code does: Ctrl+´ on Czech, Ctrl+/ unknown', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    const comment = async () => {
      const env = await withSettings();
      render(KeyboardShortcutsDialog, { context: env.context });
      env.app.interaction.shortcutsOpen = true;
      const dialog = await findDialog();
      return () =>
        within(dialog)
          .getByText('Comment or uncomment the line (or the selected lines)')
          .closest('tr')!.textContent;
    };
    try {
      const us = await comment();
      expect(us()).toContain('Ctrl+/');
      cleanup();

      const czech = new Map([
        ['Digit2', 'ě'],
        ['Equal', '´'],
        ['Slash', '-'],
      ]);
      Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: { getLayoutMap: () => Promise.resolve(czech) },
      });
      const cz = await comment();
      await waitFor(() => expect(cz()).toContain('Ctrl+´'));
      expect(cz()).not.toContain('Ctrl+-');
      // The other keys stay as they are: blame's Alt+B, Ctrl+K then S, F12 and Alt+←/→.
      const row = (text: string) =>
        within(screen.getByRole('dialog', { name: dialogName }))
          .getByText(text)
          .closest('tr')!.textContent;
      expect(row("Show the commit that last changed the cursor's line (in the editor)")).toContain(
        'Alt+B',
      );
      expect(row('Then S: save the file once without formatting (in the editor)')).toContain(
        'Ctrl+K',
      );
      expect(row('Go to the definition of the name at the cursor')).toContain('F12');
      expect(row('Go back or forward to where you were before going to a definition')).toContain(
        'Alt+←',
      );
    } finally {
      platform.mockRestore();
      Reflect.deleteProperty(navigator, 'keyboard');
    }
  });

  it('names the keys from the last layout read while the webview reads it again', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    localStorage.setItem(
      'threadgarden.shortcuts.layout',
      JSON.stringify([
        ['Digit2', 'ě'],
        ['Slash', '-'],
      ]),
    );
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: { getLayoutMap: () => new Promise(() => {}) },
    });
    try {
      const env = await withSettings();
      render(KeyboardShortcutsDialog, { context: env.context });
      env.app.interaction.shortcutsOpen = true;
      const dialog = await findDialog();
      expect(
        within(dialog)
          .getByText('Comment or uncomment the line (or the selected lines)')
          .closest('tr')!.textContent,
      ).toContain('Ctrl+´');
    } finally {
      platform.mockRestore();
      Reflect.deleteProperty(navigator, 'keyboard');
    }
  });

  it('? opens it when focus is not in a text field', async () => {
    const { context } = await withSettings();
    render(KeyboardShortcutsDialog, { context });
    await userEvent.keyboard('?');
    await findDialog();
  });

  it('? typed in the composer does not open it', async () => {
    const env = await renderChat();
    render(KeyboardShortcutsDialog, { context: env.context });
    const composer = env.composer();
    await userEvent.click(composer);
    await userEvent.keyboard('why?');
    expect(composer.textContent).toBe('why?');
    await new Promise((r) => setTimeout(r, 20));
    noDialog();
    expect(env.app.interaction.shortcutsOpen).toBe(false);
  });

  it('opens from the quick switcher command', async () => {
    const { context } = await withSettings();
    render(QuickSwitcher, { context });
    render(KeyboardShortcutsDialog, { context });
    await userEvent.keyboard('{Control>}k{/Control}');
    const input = await screen.findByRole('combobox', { name: /search chats/i });
    await userEvent.type(input, 'keyboard');
    await screen.findByRole('option', { name: /keyboard shortcuts/i });
    await userEvent.keyboard('{Enter}');
    await findDialog();
  });

  it('opens over the settings dialog, which stays with its changes; Escape closes only it', async () => {
    const env = await withSettings({ enterToSend: true });
    render(SettingsDialog, { context: env.context });
    render(KeyboardShortcutsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const settings = await screen.findByRole('dialog', { name: /settings/i });
    const enter = within(settings).getByRole('checkbox', { name: /enter sends/i });
    await userEvent.click(enter);
    await userEvent.click(within(settings).getByRole('button', { name: /keyboard shortcuts/i }));
    await findDialog();
    expect(env.app.interaction.settingsOpen).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(noDialog);
    expect(env.app.interaction.settingsOpen).toBe(true);
    expect((enter as HTMLInputElement).checked).toBe(false);
    expect(env.server.calls('settings.set')).toHaveLength(0);
  });

  it('opens from Settings → Editor too', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    render(KeyboardShortcutsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const settings = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(settings, 'Editor');
    const panel = within(settings).getByRole('tabpanel', { name: 'Editor' });
    await userEvent.click(within(panel).getByRole('button', { name: /keyboard shortcuts/i }));
    await findDialog();
    expect(env.app.interaction.settingsOpen).toBe(true);
  });

  it('does not open over another dialog', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    render(KeyboardShortcutsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    await screen.findByRole('dialog', { name: /settings/i });
    await fireEvent.keyDown(window, { key: '/', code: 'Slash', ctrlKey: true });
    await fireEvent.keyDown(document.body, { key: '?', code: 'Slash', shiftKey: true });
    await new Promise((r) => setTimeout(r, 20));
    noDialog();
    expect(env.app.interaction.shortcutsOpen).toBe(false);
  });
});

describe('shortcut tooltips', () => {
  it('the new-chat button names its shortcut in the tooltip, not in its label', async () => {
    const { context } = await setup();
    render(TabsBar, { context });
    const button = screen.getByRole('button', { name: 'New chat' });
    expect(button.getAttribute('aria-keyshortcuts')).toBe('Control+N');
    expect(button.getAttribute('aria-label')).toBe('New chat');
    await userEvent.hover(button);
    await waitFor(
      () => {
        const tooltip = document.querySelector('[data-tooltip-content]');
        expect(tooltip?.textContent).toContain('New chat');
        expect(tooltip?.querySelector('[data-shortcut-hint]')?.textContent).toBe('Ctrl+N');
      },
      { timeout: 2000 },
    );
  });

  it('the active tab close button names Ctrl+W', async () => {
    const { app, context } = await setup();
    app.tabs.openTab('a');
    render(TabsBar, { context });
    const close = await screen.findByRole('button', { name: /^close /i });
    expect(close.getAttribute('aria-keyshortcuts')).toBe('Control+W');
  });
});
