import type { MachineInfo, MachineStats } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { usageDetail } from '../../src/lib/format/machine-usage';
import type { AppState } from '../../src/lib/state/context';
import type { FakeServer } from '../service/fake-ws';
import { showCategory } from '../settings/category';
import { advertise, M1, setupTwoMachines } from './harness';

const GB = 1024 ** 3;
/** Ubuntu PC's figures in the spec: RAM 14.6 / 16 GB (91%), CPU 37% of 8 cores, 120 GB of 250 free. */
const reading = (over: Partial<MachineStats> = {}): MachineStats => ({
  at: 1,
  memory: { total: 16 * GB, used: 14.6 * GB },
  cpu: { percent: 37, cores: 8 },
  disk: { total: 250 * GB, free: 120 * GB },
  uptime: 6 * 86_400,
  ...over,
});

let apps: AppState[] = [];
afterEach(() => {
  for (const a of apps) a.machineStats.dispose();
  apps = [];
});

/** M1 runs Ubuntu, is at 0.17.1 and answers `machine.stats` with `stats`. */
const ubuntu =
  (stats: MachineStats) =>
  (s: FakeServer): void => {
    advertise(s, 'machine-stats');
    const hello = s.handlers.hello!;
    s.handlers.hello = (p) => {
      const h = hello(p) as { machine: MachineInfo };
      return { ...h, serviceVersion: '0.17.1', machine: { ...h.machine, distro: 'Ubuntu' } };
    };
    s.handlers['machine.stats'] = () => stats;
  };

const open = async (o: { stats?: MachineStats } = {}) => {
  const env = await setupTwoMachines({ configureRemote: ubuntu(o.stats ?? reading()) });
  apps.push(env.app);
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
  await showCategory(dialog, 'Machines');
  const section = within(dialog).getByRole('region', { name: 'Machines' });
  const list = within(section).getByRole('listbox', { name: 'Machines' });
  const option = (name: string | RegExp) => within(list).getByRole('option', { name });
  return { env, section, list, option };
};

describe('Settings → Machines: the list', () => {
  it('lists This PC first and selects it', async () => {
    const { section, list, option } = await open();
    const options = within(list).getAllByRole('option');
    expect(options[0]).toBe(option(/^This PC/));
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
    expect(option(/^Ubuntu PC/).getAttribute('aria-selected')).toBe('false');
    const detail = within(section).getByRole('group', { name: 'This PC' });
    const tab = within(detail).getByRole('tab', { name: 'Phone' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
  });

  it('a row shows state, OS, version and three meters', async () => {
    const { option } = await open();
    const row = await waitFor(() => {
      const r = option(/^Ubuntu PC/);
      within(r).getByRole('meter', { name: 'Ubuntu PC memory used' });
      return r;
    });
    expect(row.textContent).toContain('On');
    expect(row.textContent).toContain('Ubuntu');
    expect(row.textContent).toContain('0.17.1');
    const value = (name: string) =>
      within(row).getByRole('meter', { name }).getAttribute('aria-valuenow');
    expect(value('Ubuntu PC memory used')).toBe('91');
    expect(value('Ubuntu PC CPU used')).toBe('37');
    expect(value('Ubuntu PC disk used')).toBe('52');
    // From 90 the figure is red, and still written out.
    expect(within(row).getByText('RAM 91%').className).toContain('text-danger-700');
  });

  it("the selected machine's detail has its exact figures", async () => {
    const { section, option } = await open();
    await userEvent.click(option(/^Ubuntu PC/));
    const detail = within(section).getByRole('group', { name: 'Ubuntu PC' });
    expect(await within(detail).findByText(usageDetail(reading(), false))).toBeTruthy();
  });

  it('an off machine says so instead of meters', async () => {
    const { env, option } = await open();
    await waitFor(() =>
      within(option(/^Ubuntu PC/)).getByRole('meter', { name: 'Ubuntu PC memory used' }),
    );
    env.app.machines.deriveWith((id, link) => (id === M1 ? 'off' : link));
    await waitFor(() => expect(option(/^Ubuntu PC/).textContent).toContain('Off'));
    const row = option(/^Ubuntu PC/);
    expect(within(row).getByText("No readings while it's off")).toBeTruthy();
    expect(within(row).queryAllByRole('meter')).toEqual([]);
  });

  it('a machine that needs attention gives its reason instead of meters', async () => {
    const { env, option } = await open();
    env.app.machines.deriveWith((id, link) => (id === M1 ? 'mismatch' : link));
    await waitFor(() =>
      expect(
        within(option(/^Ubuntu PC/)).getByText('This address answers as a different machine'),
      ).toBeTruthy(),
    );
    expect(within(option(/^Ubuntu PC/)).queryAllByRole('meter')).toEqual([]);
  });

  it('no disk meter when disk is null', async () => {
    const { option } = await open({ stats: reading({ disk: null }) });
    const row = await waitFor(() => {
      const r = option(/^Ubuntu PC/);
      within(r).getByRole('meter', { name: 'Ubuntu PC memory used' });
      return r;
    });
    expect(within(row).getAllByRole('meter')).toHaveLength(2);
    expect(within(row).queryByRole('meter', { name: 'Ubuntu PC disk used' })).toBeNull();
    expect(row.textContent).not.toContain('Disk');
  });

  it('arrow keys move the selection', async () => {
    const { section, option } = await open();
    option(/^This PC/).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(option(/^Ubuntu PC/).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(option(/^Ubuntu PC/));
    expect(within(section).getByRole('group', { name: 'Ubuntu PC' })).toBeTruthy();
    await userEvent.keyboard('{ArrowUp}');
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{End}');
    expect(option(/^Ubuntu PC/).getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{Home}');
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
  });

  it('selecting a paired machine shows Connection, and the tabs switch', async () => {
    const { section, option } = await open();
    await userEvent.click(option(/^Ubuntu PC/));
    const detail = within(section).getByRole('group', { name: 'Ubuntu PC' });
    const tabs = within(detail).getByRole('tablist');
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent?.trim()),
    ).toEqual(['Connection', 'Updates']);
    const connection = within(tabs).getByRole('tab', { name: 'Connection' });
    expect(connection.getAttribute('aria-selected')).toBe('true');
    const panel = within(detail).getByRole('tabpanel', { name: 'Connection' });
    expect(within(panel).getByLabelText('Address')).toBeTruthy();

    await userEvent.click(within(tabs).getByRole('tab', { name: 'Updates' }));
    expect(within(tabs).getByRole('tab', { name: 'Updates' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(connection.getAttribute('aria-selected')).toBe('false');
    const updates = within(detail).getByRole('tabpanel', { name: 'Updates' });
    expect(within(updates).getByText(/^Threadgarden 0\.17\.1/)).toBeTruthy();
    expect(within(detail).queryByLabelText('Address')).toBeNull();

    // The arrow keys move along the tabs too.
    await userEvent.keyboard('{ArrowLeft}');
    expect(connection.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(connection);
  });

  it('removing the selected machine selects This PC', async () => {
    const { section, option } = await open();
    await userEvent.click(option(/^Ubuntu PC/));
    const detail = within(section).getByRole('group', { name: 'Ubuntu PC' });
    await userEvent.click(within(detail).getByRole('button', { name: 'Remove Ubuntu PC' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Remove Ubuntu PC?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(within(section).queryByRole('option', { name: /^Ubuntu PC/ })).toBeNull(),
    );
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
    expect(within(section).getByRole('group', { name: 'This PC' })).toBeTruthy();
  });
});
