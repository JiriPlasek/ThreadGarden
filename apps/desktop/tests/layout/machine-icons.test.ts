import { render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, onTestFinished } from 'vitest';
import MachinesSettings from '../../src/lib/components/MachinesSettings.svelte';
import { setupTwoMachines } from './harness';

const open = async () => {
  const { app, context } = await setupTwoMachines();
  onTestFinished(() => app.machineStats.dispose());
  // As at app start: from here on, a default icon is kept once given.
  await app.machines.restoreIcons();
  render(MachinesSettings, { context });
  return {
    local: screen.getByRole('option', { name: 'This PC' }),
    remote: screen.getByRole('option', { name: 'Ubuntu PC' }),
  };
};

describe('Settings → Machines icons', () => {
  it('starts with distinct defaults and changes only the selected machine', async () => {
    const { local, remote } = await open();
    expect(screen.getByRole('radio', { name: 'Monitor', checked: true })).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'Laptop' }));
    expect(local.querySelector('[data-machine-icon="laptop"]')).toBeTruthy();

    await userEvent.click(remote);
    expect(screen.getByRole('radio', { name: 'Server', checked: true })).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'Rocket' }));
    expect(remote.querySelector('[data-machine-icon="rocket"]')).toBeTruthy();
    await userEvent.click(local);
    expect(screen.getByRole('radio', { name: 'Laptop', checked: true })).toBeTruthy();
  });

  it('hides all machine icons and the picker without losing the choice', async () => {
    const { local, remote } = await open();
    const disable = screen.getByRole('checkbox', { name: 'Disable icons', checked: false });
    await userEvent.click(remote);
    await userEvent.click(screen.getByRole('radio', { name: 'Rocket' }));
    await userEvent.click(disable);
    expect(screen.queryByRole('radiogroup', { name: 'Machine icon' })).toBeNull();
    expect(local.querySelector('[data-machine-icon]')).toBeNull();
    expect(remote.querySelector('[data-machine-icon]')).toBeNull();

    await userEvent.click(disable);
    expect(screen.getByRole('radio', { name: 'Rocket', checked: true })).toBeTruthy();
    expect(remote.querySelector('[data-machine-icon="rocket"]')).toBeTruthy();
  });
});
