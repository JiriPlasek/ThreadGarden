import { CHAT_THREADS_CAPABILITY, settingsDefaults, type Settings } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { saveVoice, voice, voiceDefaults } from '../../src/lib/voice.svelte';
import { advertise, setup } from '../layout/harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  setAutostart: vi.fn(async () => {}),
}));

/** A fake service that keeps settings like the real one. */
const withSettings = async (initial: Partial<Settings> = {}, caps: string[] = []) => {
  let current: Settings = { ...settingsDefaults, ...initial };
  const env = await setup((server) => {
    if (caps.length) advertise(server, ...caps);
    server.handlers['settings.get'] = () => current;
    server.handlers['settings.set'] = (p) =>
      (current = { ...current, ...(p as Partial<Settings>) });
  });
  await env.app.settings.load();
  return { ...env, current: () => current };
};

const open = async (env: Awaited<ReturnType<typeof withSettings>>) => {
  env.app.interaction.settingsOpen = true;
  return screen.findByRole('dialog', { name: /^settings$/i });
};

const tab = (dialog: HTMLElement, name: string) => within(dialog).getByRole('tab', { name });

describe('settings in categories', () => {
  it('opens on General: its fields show, the theme gallery does not', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    expect(tab(dialog, 'General').getAttribute('aria-selected')).toBe('true');
    expect(within(dialog).getByRole('combobox', { name: /default permission mode/i })).toBeTruthy();
    expect(within(dialog).queryByRole('radiogroup', { name: 'Dark looks' })).toBeNull();
    expect(within(dialog).queryByRole('radio', { name: /graphite/i })).toBeNull();
  });

  it('the categories are a vertical tab list: arrows, Home and End move and select', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    const list = within(dialog).getByRole('tablist');
    expect(list.getAttribute('aria-orientation')).toBe('vertical');
    expect(
      within(list)
        .getAllByRole('tab')
        .map((t) => t.textContent?.trim()),
    ).toEqual([
      'General',
      'Agents',
      'Editor',
      'Voice',
      'Notifications',
      'Appearance',
      'Bottom bar',
      'Machines',
      'Updates',
      'About',
    ]);
    tab(dialog, 'General').focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(tab(dialog, 'Agents').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab(dialog, 'Agents'));
    expect(within(dialog).getByRole('textbox', { name: 'Claude Code executable' })).toBeTruthy();
    expect(within(dialog).queryByLabelText(/Threads \(experimental\)/)).toBeNull();
    await userEvent.keyboard('{End}');
    expect(tab(dialog, 'About').getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{Home}');
    expect(tab(dialog, 'General').getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{ArrowUp}');
    expect(tab(dialog, 'About').getAttribute('aria-selected')).toBe('true');
  });

  it('the panel is a tabpanel labelled by its tab', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(tab(dialog, 'Editor'));
    const panel = within(dialog).getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBeTruthy();
    expect(within(dialog).getByRole('tabpanel', { name: 'Editor' })).toBe(panel);
    expect(within(panel).getByRole('checkbox', { name: /format files on save/i })).toBeTruthy();
  });

  it('a change marks its category; Cancel and reopening start on General with no mark', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    let dialog = await open(env);
    expect(within(tab(dialog, 'General')).queryByText(/unsaved changes/i)).toBeNull();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /enter sends/i }));
    expect(within(tab(dialog, 'General')).getByText(/unsaved changes/i)).toBeTruthy();
    expect(within(tab(dialog, 'Agents')).queryByText(/unsaved changes/i)).toBeNull();

    await userEvent.click(tab(dialog, 'Appearance'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    dialog = await open(env);
    expect(tab(dialog, 'General').getAttribute('aria-selected')).toBe('true');
    expect(within(dialog).queryByText(/unsaved changes/i)).toBeNull();
  });

  it('Save with an invalid field in another category goes there and focuses it', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    const idle = within(dialog).getByRole('textbox', { name: /close idle chats/i });
    await userEvent.clear(idle);
    await userEvent.type(idle, 'abc');
    expect(within(tab(dialog, 'General')).getByText(/error/i)).toBeTruthy();

    await userEvent.click(tab(dialog, 'Appearance'));
    const save = within(dialog).getByRole('button', { name: /^save$/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    await waitFor(() => expect(document.activeElement?.id).toBe('settings-idle'));
    expect(tab(dialog, 'General').getAttribute('aria-selected')).toBe('true');
    expect(env.server.calls('settings.set')).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: /^settings$/i })).toBeTruthy();
  });

  it("settingsSection 'machines' opens on Machines with its heading focused", async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsSection = 'machines';
    const dialog = await open(env);
    expect(tab(dialog, 'Machines').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(document.activeElement?.id).toBe('settings-machines'));
  });

  it('a typed API key not yet stored marks Agents, and the main Save leaves it alone', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(tab(dialog, 'Agents'));
    expect(within(tab(dialog, 'Agents')).queryByText(/unsaved changes/i)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText(/api key/i), 'sk-ant-wobble');
    expect(within(tab(dialog, 'Agents')).getByText(/unsaved changes/i)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.app.interaction.settingsOpen).toBe(false));
    expect(env.server.calls('auth.setApiKey')).toHaveLength(0);
  });

  it('About, with nothing to focus, is itself a Tab stop; the other panels are not', async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(tab(dialog, 'About'));
    expect(within(dialog).getByRole('tabpanel', { name: 'About' }).getAttribute('tabindex')).toBe(
      '0',
    );
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(within(dialog).getByRole('tabpanel', { name: 'About' }));
    await userEvent.click(tab(dialog, 'General'));
    expect(within(dialog).getByRole('tabpanel', { name: 'General' }).hasAttribute('tabindex')).toBe(
      false,
    );
  });

  it("settingsSection 'agents' opens on Agents with the API key field focused", async () => {
    const env = await withSettings();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsSection = 'agents';
    const dialog = await open(env);
    expect(tab(dialog, 'Agents').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(document.activeElement?.id).toBe('settings-api-key'));
  });

  it("Voice keeps this device's dictation settings: Save uses them, Cancel drops them", async () => {
    try {
      const env = await withSettings();
      render(SettingsDialog, { context: env.context });
      let dialog = await open(env);
      await userEvent.click(tab(dialog, 'Voice'));
      const language = () => within(dialog).getByRole('combobox', { name: 'Language' });
      await userEvent.selectOptions(language(), 'cs');
      expect(within(tab(dialog, 'Voice')).getByText(/unsaved changes/i)).toBeTruthy();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(voice.language).toBe('auto');

      dialog = await open(env);
      await userEvent.click(tab(dialog, 'Voice'));
      expect((language() as HTMLSelectElement).value).toBe('auto');
      await userEvent.selectOptions(language(), 'cs');
      await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(voice.language).toBe('cs');
      expect(JSON.parse(localStorage.getItem('threadgarden.voice')!)).toEqual({
        microphone: null,
        language: 'cs',
      });
      // Nothing of it goes to the service.
      expect(env.server.calls('settings.set')).toHaveLength(0);
    } finally {
      saveVoice(voiceDefaults);
      localStorage.removeItem('threadgarden.voice');
    }
  });

  it('only writes thread settings after Save on a capable service', async () => {
    const env = await withSettings({}, [CHAT_THREADS_CAPABILITY]);
    render(SettingsDialog, { context: env.context });
    let dialog = await open(env);
    const enabled = () =>
      within(dialog).getByRole('checkbox', {
        name: /Threads \(experimental\)/,
      }) as HTMLInputElement;
    const limit = () =>
      within(dialog).getByRole('combobox', {
        name: 'Working at once per coordinator',
      }) as HTMLSelectElement;
    await userEvent.click(tab(dialog, 'Agents'));
    expect(enabled().checked).toBe(false);
    expect(limit().value).toBe('3');
    expect([...limit().options].map((o) => Number(o.value))).toEqual([1, 2, 3, 4, 5, 6]);
    await userEvent.click(enabled());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(env.server.calls('settings.set')).toHaveLength(0);
    dialog = await open(env);
    await userEvent.click(tab(dialog, 'Agents'));
    expect(enabled().checked).toBe(false);
    await userEvent.click(enabled());
    await userEvent.selectOptions(limit(), '6');
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() =>
      expect(env.server.calls('settings.set')[0]?.params).toEqual({
        chatThreads: true,
        chatThreadsAtOnce: 6,
      }),
    );
  });

  it('one Save from Appearance also saves a change made on General', async () => {
    const env = await withSettings({ enterToSend: true, theme: 'system' });
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /enter sends/i }));
    await userEvent.click(tab(dialog, 'Appearance'));
    await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Theme' }), 'dark');
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() =>
      expect(env.server.calls('settings.set')[0]?.params).toEqual({
        enterToSend: false,
        theme: 'dark',
      }),
    );
  });
});
