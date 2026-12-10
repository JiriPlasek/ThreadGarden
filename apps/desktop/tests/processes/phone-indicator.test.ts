import { PROCESSES_CAPABILITY, type ProcessRun } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import PhoneShell from '../../src/lib/components/phone/PhoneShell.svelte';
import { PhoneNavState } from '../../src/lib/state/phone-nav.svelte';
import { M1, project, setupTwoMachines, summary } from '../layout/harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

vi.setConfig({ testTimeout: 15_000 });

const run: ProcessRun = {
  runId: 'r1',
  key: 'k1',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/work/tg-cli',
  entry: { kind: 'script', file: 'package.json', name: 'dev' },
  cols: 80,
  rows: 24,
  startedAt: Date.now() - 60_000,
  state: 'running',
};

describe('the processes indicator on the phone', () => {
  it('is a row of the home screen opening the list; a row opens its chat', async () => {
    // The phone's own core doesn't run processes; the machine does.
    const env = await setupTwoMachines({
      m1Capabilities: ['remote', PROCESSES_CAPABILITY],
      configureRemote: (s) => {
        s.handlers['processes.all'] = () => ({ runs: [run] });
        s.handlers['projects.list'] = () => [project('p1', 'tg-cli')];
        s.handlers['sessions.list'] = () => ({
          items: [summary('c1', { cwd: '/work/tg-cli', title: 'Fix the parser' })],
        });
      },
    });
    await env.app.tabs.restore();
    const nav = new PhoneNavState();
    render(PhoneShell, { context: env.context, props: { nav } });
    await screen.findByRole('navigation', { name: 'Places' });
    const u = userEvent.setup({ pointerEventsCheck: 0 });
    await u.click(await screen.findByRole('button', { name: '▶ 1 process' }));
    const sheet = await screen.findByRole('dialog', { name: 'Processes' });
    await u.click(within(sheet).getByRole('button', { name: /^dev/ }));
    await waitFor(() => expect(env.app.tabs.active).toBe(`${M1}/c1`));
    await waitFor(() => expect(nav.level).toBe('chat'));
    expect(env.app.workspaces.of(`${M1}/c1`).tabs.some((t) => t.id === 'process:k1')).toBe(true);
  });
});
