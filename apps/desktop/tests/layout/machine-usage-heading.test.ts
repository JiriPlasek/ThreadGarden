import type { MachineStats } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import PlacesColumn from '../../src/lib/components/layout/PlacesColumn.svelte';
import { usageTitle } from '../../src/lib/format/machine-usage';
import type { AppState } from '../../src/lib/state/context';
import { advertise, M1, setupTwoMachines } from './harness';
import type { FakeServer } from '../service/fake-ws';

const GB = 1024 ** 3;
const reading = (percent: number): MachineStats => ({
  at: 1,
  memory: { total: 100 * GB, used: percent * GB },
  cpu: { percent: 10, cores: 8 },
  disk: null,
  uptime: 100,
});

let apps: AppState[] = [];
afterEach(() => {
  for (const a of apps) a.machineStats.dispose();
  apps = [];
});

const capable =
  (percent: number | null) =>
  (s: FakeServer): void => {
    advertise(s, 'machine-stats');
    if (percent !== null) s.handlers['machine.stats'] = () => reading(percent);
  };

/** The headings show RAM while the bottom bar doesn't. */
const offTheBar = (app: AppState): void => app.bottomBar.hide('machines');

const heading = async (percent: number | null) => {
  const env = await setupTwoMachines({ configureRemote: capable(percent) });
  apps.push(env.app);
  offTheBar(env.app);
  render(PlacesColumn, { context: env.context });
  return await waitFor(() => screen.getByRole('heading', { name: /ubuntu pc/i }));
};

describe('machine heading usage', () => {
  it('shows RAM after On, in red from 90', async () => {
    const h = await heading(91);
    await waitFor(() => expect(h.textContent).toContain('On · RAM 91%'));
    const ram = within(h).getByText(/RAM 91%/);
    expect(ram.className).toContain('text-danger-700');
    expect(ram.parentElement?.getAttribute('title')).toBe(usageTitle(reading(91), false));
  });

  it('is amber at 80', async () => {
    const h = await heading(80);
    const ram = await waitFor(() => within(h).getByText(/RAM 80%/));
    expect(ram.className).toContain('text-needs-you-700');
  });

  it('shows nothing extra without a reading', async () => {
    const h = await heading(null);
    await waitFor(() => expect(within(h).getByText('On')).toBeTruthy());
    expect(h.textContent).not.toContain('RAM');
  });

  it("shows nothing extra while the machine isn't On, even with a reading and an open link", async () => {
    const env = await setupTwoMachines({ configureRemote: capable(95) });
    apps.push(env.app);
    offTheBar(env.app);
    render(PlacesColumn, { context: env.context });
    const h = await waitFor(() => screen.getByRole('heading', { name: /ubuntu pc/i }));
    await waitFor(() => expect(h.textContent).toContain('On · RAM 95%'));
    expect(env.app.machineStats.reading(M1)).not.toBeNull();
    env.app.machines.deriveWith((id, link) => (id === M1 ? 'off' : link));
    await waitFor(() => expect(within(h).getByText('Off')).toBeTruthy());
    expect(env.app.machineStats.reading(M1)).not.toBeNull();
    expect(h.textContent).not.toContain('RAM');
  });

  it('leaves RAM to the bottom bar while it is there', async () => {
    const env = await setupTwoMachines({ configureRemote: capable(91) });
    apps.push(env.app);
    render(PlacesColumn, { context: env.context });
    const h = await waitFor(() => screen.getByRole('heading', { name: /ubuntu pc/i }));
    await waitFor(() => expect(env.app.machineStats.reading(M1)).not.toBeNull());
    await waitFor(() => expect(within(h).getByText('On')).toBeTruthy());
    expect(h.textContent).not.toContain('RAM');
    // Machines is on the bar, but not with its RAM.
    env.app.bottomBar.setFigure('ram', false);
    await waitFor(() => expect(h.textContent).toContain('On · RAM 91%'));
    env.app.bottomBar.setFigure('ram', true);
    await waitFor(() => expect(h.textContent).not.toContain('RAM'));
  });
});
