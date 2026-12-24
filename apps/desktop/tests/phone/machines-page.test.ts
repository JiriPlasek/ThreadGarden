import {
  AUTO_RESUME_CAPABILITY,
  settingsDefaults,
  type MachineInfo,
  type MachineStats,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import type { AppState } from '../../src/lib/state/context';
import { advertise, M1, setupTwoMachines } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';
import { showCategory } from '../settings/category';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

vi.setConfig({ testTimeout: 15_000 });

const GB = 1024 ** 3;
const READING: MachineStats = {
  at: 1,
  memory: { total: 16 * GB, used: 14.6 * GB },
  cpu: { percent: 37, cores: 8 },
  disk: { total: 250 * GB, free: 120 * GB },
  uptime: 6 * 86_400,
};
const HINT = "Enter this machine's plug details to turn it on from here";

let apps: AppState[] = [];
afterEach(() => {
  for (const a of apps) {
    a.machineStats.dispose();
    a.power.stop();
  }
  apps = [];
});

/** Ubuntu PC (M1) can continue chats after a usage limit and answers `machine.stats`. */
const ubuntu = (s: FakeServer): void => {
  advertise(s, 'machine-stats', AUTO_RESUME_CAPABILITY);
  const hello = s.handlers.hello!;
  s.handlers.hello = (p) => {
    const h = hello(p) as { machine: MachineInfo };
    return { ...h, serviceVersion: '0.17.1', machine: { ...h.machine, distro: 'Ubuntu' } };
  };
  s.handlers['machine.stats'] = () => READING;
  s.handlers['settings.get'] = () => ({ autoResume: false });
};

const start = async (o: { more?: { id: string; name: string }[] } = {}) => {
  const env = await setupTwoMachines({
    configure: (s) => (s.handlers['settings.get'] = () => settingsDefaults),
    configureRemote: ubuntu,
    ...(o.more ? { more: o.more } : {}),
  });
  apps.push(env.app);
  render(SettingsDialog, { context: env.context });
  return env;
};

/** Settings open on the phone's Machines page; `section` is the page's region. */
const openMachines = async (o: { more?: { id: string; name: string }[] } = {}) => {
  const env = await start(o);
  env.app.interaction.settingsOpen = true;
  const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
  await showCategory(dialog, 'Machines');
  const section = within(dialog).getByRole('region', { name: 'Machines' });
  const list = () => within(section).getByRole('list', { name: 'Machines' });
  const row = (name: string) => within(list()).getByRole('button', { name });
  return { env, dialog, section, list, row };
};

/** The page's sections, by their headings. */
const headings = (page: HTMLElement): string[] =>
  within(page)
    .getAllByRole('region')
    .map((r) => within(r).getAllByRole('heading')[0]!.textContent?.trim() ?? '');

describe("the phone's Machines: a list, then each machine's page", () => {
  it('the list is the page', async () => {
    const { section, row } = await openMachines();
    const ubuntuRow = row('Ubuntu PC');
    // Nothing is selected and no machine's detail shows.
    expect(within(section).queryByRole('listbox')).toBeNull();
    expect(within(section).queryByRole('option')).toBeNull();
    expect(within(section).queryByRole('group', { name: 'Ubuntu PC' })).toBeNull();
    expect(within(section).queryByRole('tablist')).toBeNull();
    expect(within(section).queryByRole('button', { name: 'Back to machines' })).toBeNull();
    // The meters wrap under the name: a row is two lines.
    const meter = await within(ubuntuRow).findByRole('meter', { name: 'Ubuntu PC memory used' });
    const nameLine = within(ubuntuRow).getByText('Ubuntu PC').parentElement!;
    expect(nameLine.contains(meter)).toBe(false);
    const meters = meter.closest('.grid-cols-3')!;
    expect(meters.classList).toContain('w-full');
    expect(meters.classList).not.toContain('w-60');
    expect(ubuntuRow.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('tapping a machine opens its page with sections stacked', async () => {
    const { section, list, row } = await openMachines();
    await userEvent.click(row('Ubuntu PC'));

    const page = within(section).getByRole('group', { name: 'Ubuntu PC' });
    expect(within(section).queryByRole('list', { name: 'Machines' })).toBeNull();
    expect(within(page).queryByRole('tablist')).toBeNull();
    expect(within(page).queryByRole('tab')).toBeNull();
    expect(headings(page)).toEqual(['Connection', 'Power', 'Updates', 'Chats']);
    // Each part under its heading, all at once: the phone's own plug details under Power.
    const connection = within(page).getByRole('region', { name: 'Connection' });
    expect(within(connection).getByRole('button', { name: 'Remove Ubuntu PC' })).toBeTruthy();
    const power = within(page).getByRole('region', { name: 'Power' });
    expect(within(power).getByText(HINT)).toBeTruthy();
    expect(within(power).getByRole('button', { name: 'Plug details…' })).toBeTruthy();
    const chats = within(page).getByRole('region', { name: 'Chats' });
    expect(within(chats).getByLabelText(/^continue chats after a usage limit$/i)).toBeTruthy();

    const back = within(section).getByRole('button', { name: 'Back to machines' });
    expect(back.textContent?.trim()).toBe('Machines');
    await userEvent.click(back);
    expect(list()).toBeTruthy();
    expect(within(section).queryByRole('group', { name: 'Ubuntu PC' })).toBeNull();
    // The focus is back on the row just left.
    await waitFor(() => expect(document.activeElement).toBe(row('Ubuntu PC')));
  });

  it("a machine's figures stay under its name", async () => {
    const { section, row } = await openMachines();
    await userEvent.click(row('Ubuntu PC'));
    const page = within(section).getByRole('group', { name: 'Ubuntu PC' });
    const figures = await within(page).findByText(/^RAM 14\.6/);
    // On the desktop they stand at the right, beside History.
    expect(figures.closest('.ml-auto')).toBeNull();
  });

  it('Open settings for a machine goes straight to its page', async () => {
    const env = await start();
    env.app.interaction.settingsSection = 'machines';
    env.app.interaction.settingsMachine = M1;
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    const page = await within(dialog).findByRole('group', { name: 'Ubuntu PC' });
    expect(headings(page)[0]).toBe('Connection');
    expect(within(dialog).getByRole('button', { name: 'Back to machines' })).toBeTruthy();
    expect(within(dialog).queryByRole('list', { name: 'Machines' })).toBeNull();
    expect(env.app.interaction.settingsMachine).toBeNull();
  });

  it('removing the open machine returns to the list', async () => {
    const { section, list, row } = await openMachines({
      more: [{ id: 'machine-2', name: 'Fedora PC' }],
    });
    await userEvent.click(row('Ubuntu PC'));
    const page = within(section).getByRole('group', { name: 'Ubuntu PC' });
    await userEvent.click(within(page).getByRole('button', { name: 'Remove Ubuntu PC' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Remove Ubuntu PC?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(within(section).queryByRole('group')).toBeNull());
    expect(within(list()).queryByRole('button', { name: 'Ubuntu PC' })).toBeNull();
    expect(row('Fedora PC')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Back to machines' })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(document.getElementById('settings-machines')),
    );
  });

  it("Android's Back goes from a machine's page to the list, then to Settings' list", async () => {
    const { dialog, section, list, row } = await openMachines();
    await userEvent.click(row('Ubuntu PC'));
    within(section).getByRole('group', { name: 'Ubuntu PC' });

    // The phone's Back reaches the dialog as Escape (`PhoneShell`).
    const back = () =>
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    back();
    await waitFor(() => expect(list()).toBeTruthy());
    expect(within(dialog).getByRole('button', { name: 'Back to settings' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(row('Ubuntu PC')));

    back();
    await waitFor(() =>
      expect(within(dialog).getByRole('list', { name: 'Settings categories' })).toBeTruthy(),
    );
  });

  it("leaving Machines with Settings' own back and returning shows the list, not the last page", async () => {
    const { dialog, section, list, row } = await openMachines();
    await userEvent.click(row('Ubuntu PC'));
    within(section).getByRole('group', { name: 'Ubuntu PC' });

    await userEvent.click(within(dialog).getByRole('button', { name: 'Back to settings' }));
    await showCategory(dialog, 'Machines');
    expect(list()).toBeTruthy();
    expect(within(section).queryByRole('group', { name: 'Ubuntu PC' })).toBeNull();
  });
});
