import { settingsDefaults, type Settings } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import PhoneShell from '../../src/lib/components/phone/PhoneShell.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { PhoneNavState } from '../../src/lib/state/phone-nav.svelte';
import { setupTwoMachines } from '../layout/harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
  keepAlive: {
    status: vi.fn(async () => ({
      connected: true,
      batteryExempt: true,
      notificationsAllowed: true,
    })),
    requestBatteryExemption: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
  },
}));

const start = async () => {
  let current: Settings = { ...settingsDefaults };
  const env = await setupTwoMachines({
    configure: (s) => {
      s.handlers['settings.get'] = () => current;
      s.handlers['settings.set'] = (p) => (current = { ...current, ...(p as Partial<Settings>) });
    },
  });
  await env.app.settings.load();
  return env;
};

const open = async (env: Awaited<ReturnType<typeof start>>) => {
  env.app.interaction.settingsOpen = true;
  return screen.findByRole('dialog', { name: /^settings$/i });
};

const ROWS = ['General', 'Notifications', 'Appearance', 'Accounts', 'Machines', 'This phone'];

describe("the phone's Settings: a list, then a page", () => {
  it('opens on a list of five categories, with no category shown', async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    const list = within(dialog).getByRole('list', { name: 'Settings categories' });
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent?.trim()),
    ).toEqual(ROWS);
    expect(within(dialog).queryByRole('tablist')).toBeNull();
    expect(within(dialog).queryByRole('combobox', { name: 'Theme' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Back to settings' })).toBeNull();
  });

  it('a row opens its page, with Back and its name; Back returns to the list', async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Appearance' }));
    expect(within(dialog).getByRole('combobox', { name: 'Theme' })).toBeTruthy();
    expect(within(dialog).queryByRole('list', { name: 'Settings categories' })).toBeNull();
    const back = within(dialog).getByRole('button', { name: 'Back to settings' });
    expect(within(back.parentElement!).getByText('Appearance')).toBeTruthy();
    // The dialog is still Settings to a screen reader.
    expect(screen.getByRole('dialog', { name: /^settings$/i })).toBe(dialog);

    await userEvent.click(back);
    expect(within(dialog).getByRole('list', { name: 'Settings categories' })).toBeTruthy();
    // The focus is back on the row just left.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Appearance' }),
      ),
    );
    expect(within(dialog).queryByRole('combobox', { name: 'Theme' })).toBeNull();
    expect(env.app.interaction.settingsOpen).toBe(true);
  });

  it("Android's Back goes from a page to the list, and from the list closes Settings", async () => {
    const env = await start();
    const ops: string[] = [];
    const nav = new PhoneNavState();
    nav.bind({
      push: (l, o) => void ops.push(`push ${l}${o?.dialog ? ' dialog' : ''}`),
      replace: (l) => void ops.push(`replace ${l}`),
      back: (n) => void ops.push(`back ${n}`),
    });
    render(PhoneShell, { context: env.context, props: { nav } });
    render(SettingsDialog, { context: env.context });
    await screen.findByRole('navigation', { name: 'Places' });
    const dialog = await open(env);
    await waitFor(() => expect(ops).toEqual(['push places dialog']));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Appearance' }));

    // Back: the history leaves the dialog's entry; the page goes, Settings stays, with an
    // entry again for the next Back.
    nav.popped('places');
    await waitFor(() =>
      expect(within(dialog).getByRole('list', { name: 'Settings categories' })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Appearance' }),
      ),
    );
    expect(env.app.interaction.settingsOpen).toBe(true);
    await waitFor(() => expect(ops).toEqual(['push places dialog', 'push places dialog']));

    // Back on the list closes Settings; the level stays.
    nav.popped('places');
    await waitFor(() => expect(env.app.interaction.settingsOpen).toBe(false));
    expect(nav.level).toBe('places');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ops).toEqual(['push places dialog', 'push places dialog']);
  });

  it('enables team controls on this phone independently of the paired machines', async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    const dialog = within(await open(env));
    await userEvent.click(dialog.getByRole('button', { name: 'This phone' }));
    const option = dialog.getByRole('checkbox', {
      name: /Claude and Codex together/,
    }) as HTMLInputElement;
    expect(option.checked).toBe(false);
    await userEvent.click(option);
    await userEvent.click(dialog.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.app.settings.agentTeam).toBe(true));
    expect(env.server.calls('uiState.set').map((c) => c.params)).toContainEqual({
      key: 'experimental.agentTeam',
      value: true,
    });
    expect(env.remote.calls('uiState.set')).toHaveLength(0);
  });

  it('Save on a page saves and closes', async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Notifications' }));
    await userEvent.click(within(dialog).getByLabelText(/notify when a chat finishes/i));
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.app.interaction.settingsOpen).toBe(false));
    expect(env.server.calls('settings.set')[0]?.params).toEqual({ notifyOnFinish: false });
  });

  it('a change marks its row, and the page for format on save is General', async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    const dialog = await open(env);
    await userEvent.click(within(dialog).getByRole('button', { name: 'General' }));
    await userEvent.click(within(dialog).getByLabelText(/^format files on save$/i));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back to settings' }));
    expect(
      within(within(dialog).getByRole('button', { name: /^General/ })).getByText('Unsaved changes'),
    ).toBeTruthy();
  });

  it("settingsSection 'machines' opens the Machines page", async () => {
    const env = await start();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsSection = 'machines';
    const dialog = await open(env);
    const machines = await within(dialog).findByRole('list', { name: 'Machines' });
    expect(within(machines).getByRole('button', { name: 'Ubuntu PC' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Back to settings' })).toBeTruthy();
  });
});
