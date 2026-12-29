import { MEMORY_LIMIT_CAPABILITY, type MemoryLimit } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { RpcFail } from '../service/fake-ws';
import { selectMachine, showCategory } from '../settings/category';
import { setupTwoMachines } from './harness';

const GB = 1024 ** 3;

/** Settings → Machines → Ubuntu PC → Memory, on a machine with 128 GB. */
const openMemory = async (percent: number | null, fail?: RpcFail) => {
  let limit: MemoryLimit = { percent, totalBytes: 128 * GB, usedBytes: 6.5 * GB };
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', MEMORY_LIMIT_CAPABILITY],
    configureRemote: (s) => {
      s.handlers['machine.memoryLimit'] = () => limit;
      s.handlers['machine.setMemoryLimit'] = (p) => {
        if (fail) throw fail;
        return (limit = { ...limit, percent: (p as { percent: number | null }).percent });
      };
    },
  });
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
  await showCategory(dialog, 'Machines');
  const card = await selectMachine(dialog, 'Ubuntu PC');
  await userEvent.click(within(card).getByRole('tab', { name: 'Memory' }));
  const select = within(card).getByLabelText<HTMLSelectElement>('Most memory Threadgarden may use');
  await waitFor(() => expect(select.disabled).toBe(false));
  const shown = () => select.selectedOptions[0]!.textContent;
  return { env, card, select, shown };
};

describe('Settings → Machines → Memory', () => {
  it('shows the limit as a share and an amount, and changes it at once', async () => {
    const { env, card, select, shown } = await openMemory(75);
    expect(shown()).toBe('75% (96 GB)');
    expect(card.textContent).toMatch(/They use 6.5 GB of the machine's 128 GB now/);
    await userEvent.selectOptions(select, '25% (32 GB)');
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(shown()).toBe('25% (32 GB)');
    expect(env.remote.calls('machine.setMemoryLimit').map((c) => c.params)).toEqual([
      { percent: 25 },
    ]);
  });

  it('can take the limit away, and says what that risks', async () => {
    const { env, card, select, shown } = await openMemory(75);
    await userEvent.selectOptions(select, 'No limit');
    await waitFor(() => expect(card.textContent).toMatch(/Without a limit/));
    expect(shown()).toBe('No limit');
    expect(env.remote.calls('machine.setMemoryLimit')[0]!.params).toEqual({ percent: null });
  });

  it('offers a limit set in a terminal too', async () => {
    const { shown } = await openMemory(83);
    expect(shown()).toBe('83% (106 GB)');
  });

  it('keeps the old limit and says why when the machine refuses', async () => {
    const { card, select, shown } = await openMemory(
      75,
      new RpcFail('MEMORY_LIMIT_TOO_LOW', 'Threadgarden and its agents use 6.5 GB right now.'),
    );
    await userEvent.selectOptions(select, '10% (12.8 GB)');
    expect((await within(card).findByRole('alert')).textContent).toMatch(/use 6.5 GB right now/);
    expect(shown()).toBe('75% (96 GB)');
  });
});
