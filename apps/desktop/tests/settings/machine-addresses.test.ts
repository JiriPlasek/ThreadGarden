import { MAX_MACHINE_ADDRESSES, type PairedMachine } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { M1, pairedMachine, setupTwoMachines } from '../layout/harness';
import { showCategory } from './category';

const ALSO = /also reachable at/i;
/** An extra address row: Address 2, Address 3… (Address itself is the first). */
const EXTRA = /^Address [2-9]$/;
const REMOVE = /^Remove address [2-9]$/;

/** Settings → Machines for "wobble", a machine kept like the service does (`addresses` null: an older service). */
const start = async (addresses: string[] | null) => {
  let machine: PairedMachine = {
    ...pairedMachine(M1, 'wobble'),
    address: addresses?.[0] ?? '192.0.2.10',
    ...(addresses ? { addresses } : {}),
  };
  const env = await setupTwoMachines({
    configure: (s) => {
      s.handlers['machines.list'] = () => [machine];
      s.handlers['machines.update'] = (p) => {
        const q = p as { addresses?: string[]; port?: number };
        machine = {
          ...machine,
          ...(q.addresses ? { addresses: q.addresses, address: q.addresses[0]! } : {}),
          ...(q.port ? { port: q.port } : {}),
        };
        return machine;
      };
    },
  });
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  const settings = await screen.findByRole('dialog', { name: /^settings$/i });
  await showCategory(settings, 'Machines');
  const card = within(settings).getByRole('group', { name: 'wobble' });
  const save = () => userEvent.click(within(card).getByRole('button', { name: /^save wobble$/i }));
  const updates = () => env.server.calls('machines.update').map((c) => c.params);
  return { env, card, save, updates };
};

describe('Settings → Machines: more than one address', () => {
  it('shows extra addresses and saves the ordered list', async () => {
    const { card, save, updates } = await start(['192.0.2.10', '100.64.0.7']);
    expect((within(card).getByLabelText('Address') as HTMLInputElement).value).toBe('192.0.2.10');
    const rows = within(card).getAllByLabelText(EXTRA) as HTMLInputElement[];
    expect(rows.map((r) => r.value)).toEqual(['100.64.0.7']);
    expect(
      within(card).getByText('Tried after the first one: a Tailscale address, say.'),
    ).toBeTruthy();

    await userEvent.click(within(card).getByRole('button', { name: ALSO }));
    const added = within(card).getAllByLabelText(EXTRA);
    await userEvent.type(added[1]!, '100.64.0.8');
    await save();
    await waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0]).toMatchObject({
      machineId: M1,
      addresses: ['192.0.2.10', '100.64.0.7', '100.64.0.8'],
    });

    await userEvent.click(within(card).getAllByRole('button', { name: REMOVE })[0]!);
    await save();
    await waitFor(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]).toMatchObject({ addresses: ['192.0.2.10', '100.64.0.8'] });
  });

  it('drops an empty added row on save', async () => {
    const { card, save, updates } = await start(['192.0.2.10']);
    await userEvent.click(within(card).getByRole('button', { name: ALSO }));
    await userEvent.click(within(card).getByRole('button', { name: ALSO }));
    const rows = within(card).getAllByLabelText(EXTRA);
    expect(rows).toHaveLength(2);
    await userEvent.type(rows[1]!, '100.64.0.7');
    await save();
    await waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0]).toMatchObject({ addresses: ['192.0.2.10', '100.64.0.7'] });
  });

  it('refuses a duplicate', async () => {
    const { card, save, updates } = await start(['192.0.2.10', '100.64.0.7']);
    const row = within(card).getByLabelText(EXTRA);
    await userEvent.clear(row);
    await userEvent.type(row, ' 192.0.2.10 ');
    await save();
    expect((await within(card).findByRole('alert')).textContent).toBe('Each address only once.');
    expect(updates()).toEqual([]);
  });

  it('has no add button at the most addresses', async () => {
    const all = ['192.0.2.10', '100.64.0.7', '100.64.0.8', '100.64.0.9'];
    expect(all).toHaveLength(MAX_MACHINE_ADDRESSES);
    const { card } = await start(all);
    expect(within(card).getAllByLabelText(EXTRA)).toHaveLength(3);
    expect(within(card).queryByRole('button', { name: ALSO })).toBeNull();
  });

  it('shows only Address when the service does not list addresses', async () => {
    const { card } = await start(null);
    expect(within(card).getByLabelText('Address')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: ALSO })).toBeNull();
    expect(within(card).queryByLabelText(EXTRA)).toBeNull();
  });

  it('saves a lone address when the service does not list addresses', async () => {
    const { card, save, updates } = await start(null);
    const address = within(card).getByLabelText('Address');
    await userEvent.clear(address);
    await userEvent.type(address, '192.0.2.99');
    await save();
    await waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0]).toMatchObject({ machineId: M1, address: '192.0.2.99' });
    expect(updates()[0]).not.toHaveProperty('addresses');
    expect(within(card).queryByRole('button', { name: ALSO })).toBeNull();
  });
  it('names each row by its place and keeps the focus where the keyboard was', async () => {
    const { card } = await start(['192.0.2.10', '100.64.0.7', '100.64.0.8']);
    expect(within(card).getByLabelText('Address 2')).toBeTruthy();
    expect(within(card).getByLabelText('Address 3')).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Remove address 3' })).toBeTruthy();

    await userEvent.click(within(card).getByRole('button', { name: ALSO }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByLabelText('Address 4')),
    );

    // Removing a row hands the focus to the row that takes its place…
    await userEvent.click(within(card).getByRole('button', { name: 'Remove address 2' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByLabelText('Address 2')),
    );
    // …or to the one before it when it was the last…
    await userEvent.click(within(card).getByRole('button', { name: 'Remove address 3' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByLabelText('Address 2')),
    );
    // …and to "Also reachable at…" when none is left.
    await userEvent.click(within(card).getByRole('button', { name: 'Remove address 2' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByRole('button', { name: ALSO })),
    );
  });
});
