import {
  AUTO_RESUME_CAPABILITY,
  CHAT_THREADS_CAPABILITY,
  POWER_CAPABILITY,
  type MachineInfo,
  type MachineStats,
  type PowerConfig,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import MachineHeading from '../../src/lib/components/layout/MachineHeading.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { usageDetail } from '../../src/lib/format/machine-usage';
import type { AppState } from '../../src/lib/state/context';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { selectMachine, showCategory, showTab } from '../settings/category';
import { advertise, LOCAL, M1, ordered, pairedMachine, setupTwoMachines } from './harness';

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

const open = async (o: { stats?: MachineStats; configure?: (s: FakeServer) => void } = {}) => {
  const env = await setupTwoMachines({
    configure: o.configure,
    configureRemote: ubuntu(o.stats ?? reading()),
  });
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

  it('selects This PC wherever the user put it', async () => {
    const { list, option } = await open({ configure: ordered(M1, LOCAL) });
    expect(within(list).getAllByRole('option')).toEqual([option(/^Ubuntu PC/), option(/^This PC/)]);
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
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

  it("a row's description includes its usage figures", async () => {
    const { option } = await open();
    const row = await waitFor(() => {
      const r = option(/^Ubuntu PC/);
      within(r).getByRole('meter', { name: 'Ubuntu PC memory used' });
      return r;
    });
    const text = (row.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(text).toContain('RAM 91%');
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

  it("the tabs' and the panel's ids are the machine's own", async () => {
    const { section, option } = await open();
    await userEvent.click(option(/^Ubuntu PC/));
    const detail = within(section).getByRole('group', { name: 'Ubuntu PC' });
    const tab = within(detail).getByRole('tab', { name: 'Connection' });
    const panel = within(detail).getByRole('tabpanel');
    expect(tab.id).toBe(`machine-${M1}-tab-connection`);
    expect(panel.id).toBe(`machine-${M1}-panel`);
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
  });

  it('a paired machine that never connected says its version is not known yet', async () => {
    const env = await setupTwoMachines({
      waitForOn: false,
      configureRemote: (s) => (s.refuse = true),
    });
    apps.push(env.app);
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    await showCategory(dialog, 'Machines');
    const section = within(dialog).getByRole('region', { name: 'Machines' });
    const detail = await selectMachine(section, 'Ubuntu PC');
    await showTab(detail, 'Updates');
    const panel = within(detail).getByRole('tabpanel', { name: 'Updates' });
    expect(
      within(panel).getByText('Not reached yet: its version shows once it connects.'),
    ).toBeTruthy();
  });

  it('falls back to Connection when the open tab goes away', async () => {
    const CONFIG: PowerConfig = {
      kind: 'tasmota-zigbee',
      address: '192.168.1.9',
      device: 'PC_plug',
      offWatts: 5,
      minOffSeconds: 90,
      measured: { running: null, standby: null },
    };
    const env = await setupTwoMachines({
      m1Capabilities: ['remote', POWER_CAPABILITY],
      configure: (s) => {
        s.handlers['power.list'] = () => [{ machineId: M1, config: CONFIG }];
        s.handlers['power.reading'] = () => ({ on: true, watts: 47, at: Date.now() });
      },
    });
    const section = await (async () => {
      apps.push(env.app);
      render(SettingsDialog, { context: env.context });
      env.app.interaction.settingsOpen = true;
      const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
      await showCategory(dialog, 'Machines');
      return within(dialog).getByRole('region', { name: 'Machines' });
    })();
    const detail = await selectMachine(section, 'Ubuntu PC');
    await showTab(detail, 'Power');
    expect(within(detail).getByRole('tab', { name: 'Power' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    // It reconnects and its hello no longer has power control.
    const hello = env.remote.handlers.hello!;
    env.remote.handlers.hello = (p) => {
      const h = hello(p) as { machine: MachineInfo };
      return { ...h, machine: { ...h.machine, capabilities: ['remote'] } };
    };
    env.remote.drop();
    await waitFor(() => expect(within(detail).queryByRole('tab', { name: 'Power' })).toBeNull());
    expect(
      within(detail).getByRole('tab', { name: 'Connection' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(detail).getByRole('tabpanel', { name: 'Connection' })).toBeTruthy();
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

describe('Settings → Machines: Open settings', () => {
  it('Open settings on a machine that needs attention selects it on Connection', async () => {
    const env = await setupTwoMachines({ m1Status: 'mismatch' });
    apps.push(env.app);
    render(MachineHeading, {
      context: env.context,
      props: { machine: env.app.machines.get(M1)!, collapsed: false, onToggle: () => {} },
    });
    await userEvent.click(screen.getByRole('button', { name: /open settings/i }));
    render(SettingsDialog, { context: env.context });
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    const list = await within(dialog).findByRole('listbox', { name: 'Machines' });
    await waitFor(() =>
      expect(
        within(list)
          .getByRole('option', { name: /^Ubuntu PC/ })
          .getAttribute('aria-selected'),
      ).toBe('true'),
    );
    const detail = within(dialog).getByRole('group', { name: 'Ubuntu PC' });
    expect(
      within(detail).getByRole('tab', { name: 'Connection' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(env.app.interaction.settingsMachine).toBeNull();
  });

  it('an unknown machine id opens on This PC', async () => {
    const env = await setupTwoMachines();
    apps.push(env.app);
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsSection = 'machines';
    env.app.interaction.settingsMachine = 'gone';
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    const list = await within(dialog).findByRole('listbox', { name: 'Machines' });
    expect(
      within(list)
        .getByRole('option', { name: /^This PC/ })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('re-pairing a removed machine does not select it again', async () => {
    const { env, section, option } = await open();
    await userEvent.click(option(/^Ubuntu PC/));
    const detail = within(section).getByRole('group', { name: 'Ubuntu PC' });
    await userEvent.click(within(detail).getByRole('button', { name: 'Remove Ubuntu PC' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Remove Ubuntu PC?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(within(section).queryByRole('option', { name: /^Ubuntu PC/ })).toBeNull(),
    );
    env.server.handlers['machines.pair'] = () => ({
      machine: pairedMachine(M1, 'Ubuntu PC'),
      token: 'tok',
    });
    await env.app.machines.pair({ address: '192.168.1.5', code: 'C', deviceName: 'Laptop' });
    await within(section).findByRole('option', { name: /^Ubuntu PC/ });
    expect(option(/^This PC/).getAttribute('aria-selected')).toBe('true');
  });
});

describe('Settings → Machines: the detail follows the selected machine', () => {
  const M2 = 'machine-2';

  const settingsOf = async (env: Awaited<ReturnType<typeof setupTwoMachines>>) => {
    apps.push(env.app);
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    await showCategory(dialog, 'Machines');
    return within(dialog).getByRole('region', { name: 'Machines' });
  };

  it('applies thread settings only to the selected machine and rolls back a failed save', async () => {
    const caps = ['remote', CHAT_THREADS_CAPABILITY];
    const env = await setupTwoMachines({
      m1Capabilities: caps,
      configureRemote: (s) => {
        s.handlers['settings.get'] = () => ({ chatThreads: true, chatThreadsAtOnce: 2 });
        s.handlers['settings.set'] = () => {
          throw new RpcFail('NOT_SUPPORTED', 'Save failed');
        };
      },
      more: [{ id: M2, name: 'Fedora PC', capabilities: caps }],
    });
    const other = env.others[M2]!;
    other.handlers['settings.get'] = () => ({ chatThreads: false, chatThreadsAtOnce: 4 });
    other.handlers['settings.set'] = () => ({ chatThreads: true, chatThreadsAtOnce: 4 });
    const section = await settingsOf(env);
    const ubuntu = await selectMachine(section, 'Ubuntu PC');
    await showTab(ubuntu, 'Chats');
    expect(within(ubuntu).queryByLabelText(/continue chats after/i)).toBeNull();
    const limit = (await within(ubuntu).findByLabelText(
      'Working at once per coordinator',
    )) as HTMLSelectElement;
    expect(limit.value).toBe('2');
    await userEvent.selectOptions(limit, '6');
    expect(await within(ubuntu).findByText('Save failed')).toBeTruthy();
    expect(limit.value).toBe('2');
    expect(env.remote.calls('settings.set')[0]?.params).toEqual({ chatThreadsAtOnce: 6 });
    const fedora = await selectMachine(section, 'Fedora PC');
    const toggle = (await within(fedora).findByLabelText(
      'Threads (experimental)',
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await userEvent.click(toggle);
    expect(other.calls('settings.set')[0]?.params).toEqual({ chatThreads: true });
    expect(env.server.calls('settings.set')).toHaveLength(0);
    other.refuse = true;
    other.drop();
    expect(await within(fedora).findByText(/Connect to Fedora PC to change Threads/)).toBeTruthy();
  });

  it("another machine's Chats tab never shows the first one's setting", async () => {
    const caps = ['remote', AUTO_RESUME_CAPABILITY];
    const env = await setupTwoMachines({
      m1Capabilities: caps,
      configureRemote: (s) => (s.handlers['settings.get'] = () => ({ autoResume: true })),
      more: [{ id: M2, name: 'Fedora PC', capabilities: caps }],
    });
    await waitFor(() => expect(env.app.machines.get(M2)?.status).toBe('on'));
    // Fedora PC goes away: it says nothing more, its last hello stays.
    env.others[M2]!.refuse = true;
    env.others[M2]!.drop();
    await waitFor(() => expect(env.app.machines.get(M2)?.status).not.toBe('on'));
    const section = await settingsOf(env);
    const NAME = /^continue chats after a usage limit$/i;

    const ubuntu = await selectMachine(section, 'Ubuntu PC');
    await showTab(ubuntu, 'Chats');
    const first = within(ubuntu).getByLabelText(NAME) as HTMLInputElement;
    await waitFor(() => expect(first.checked).toBe(true));

    const fedora = await selectMachine(section, 'Fedora PC');
    const second = within(fedora).getByLabelText(NAME) as HTMLInputElement;
    expect(second.checked).toBe(false);
    expect(second.disabled).toBe(true);
    expect(within(fedora).getByText('Changed while Fedora PC is on.')).toBeTruthy();
  });

  it("another machine's Power tab never shows what was typed for the first one", async () => {
    const CONFIG: PowerConfig = {
      kind: 'tasmota-zigbee',
      address: '192.168.1.9',
      device: 'PC_plug',
      offWatts: 5,
      minOffSeconds: 90,
      measured: { running: null, standby: null },
    };
    const caps = ['remote', POWER_CAPABILITY];
    const env = await setupTwoMachines({
      m1Capabilities: caps,
      more: [{ id: M2, name: 'Fedora PC', capabilities: caps }],
      configure: (s) => {
        s.handlers['power.list'] = () => [
          { machineId: M1, config: CONFIG },
          { machineId: M2, config: { ...CONFIG, address: '192.168.1.10' } },
        ];
        s.handlers['power.reading'] = () => ({ on: true, watts: 47, at: Date.now() });
        s.handlers['power.unlock'] = () => ({});
        s.handlers['power.noteMeasurement'] = () => ({});
      },
    });
    await waitFor(() => expect(env.app.power.config(M2)).not.toBeNull());
    const section = await settingsOf(env);
    const off = (card: HTMLElement) =>
      within(within(card).getByRole('group', { name: 'Power control' })).getByLabelText(
        'Off below (W)',
      ) as HTMLInputElement;
    const save = (card: HTMLElement) =>
      within(within(card).getByRole('group', { name: 'Power control' })).getByRole('button', {
        name: 'Save',
      }) as HTMLButtonElement;

    const ubuntu = await selectMachine(section, 'Ubuntu PC');
    await showTab(ubuntu, 'Power');
    await waitFor(() => expect(off(ubuntu).value).toBe('5'));
    await userEvent.clear(off(ubuntu));
    await userEvent.type(off(ubuntu), '8');
    expect(save(ubuntu).disabled).toBe(false);

    const fedora = await selectMachine(section, 'Fedora PC');
    await within(fedora).findByText('192.168.1.10');
    expect(off(fedora).value).toBe('5');
    expect(save(fedora).disabled).toBe(true);
  });
});
