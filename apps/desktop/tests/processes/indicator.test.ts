import { PROCESSES_CAPABILITY, type ProcessRun } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import AgentsStrip from '../../src/lib/components/layout/AgentsStrip.svelte';
import ProcessesIndicator from '../../src/lib/components/processes/ProcessesIndicator.svelte';
import { folderIn } from '../../src/lib/components/processes/run-chat';
import {
  advertise,
  LOCAL,
  M1,
  project,
  setup as setupAny,
  setupTwoMachines as setupTwoAny,
  summary,
} from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

vi.setConfig({ testTimeout: 15_000 });

const ENTRY = { kind: 'script', file: 'package.json', name: 'dev' } as const;

/** The harness's machines, running processes (the app asks only those). */
const withProcesses =
  (configure?: (s: FakeServer) => void) =>
  (s: FakeServer): void => {
    advertise(s, PROCESSES_CAPABILITY);
    configure?.(s);
  };
const setup = (configure?: (s: FakeServer) => void) => setupAny(withProcesses(configure));
const setupTwoMachines = (o: NonNullable<Parameters<typeof setupTwoAny>[0]> = {}) =>
  setupTwoAny({
    ...o,
    configure: withProcesses(o.configure),
    configureRemote: withProcesses(o.configureRemote),
  });

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: 'r1',
  key: 'k1',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/work/alpha',
  entry: ENTRY,
  cols: 80,
  rows: 24,
  startedAt: Date.now() - 12 * 60_000,
  state: 'running',
  port: 5173,
  ...over,
});

const failedRun = (): ProcessRun =>
  run({ state: 'ended', endReason: 'exit', exitCode: 1, endedAt: Date.now() });

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

/** Opens the popover (floating-ui measures its anchor: jsdom has no layout). */
const openList = async (u: ReturnType<typeof user>, name: string): Promise<HTMLElement> => {
  const pill = await screen.findByRole('button', { name });
  pill.getClientRects = () => [new DOMRect(0, 0, 80, 24)] as unknown as DOMRectList;
  await u.click(pill);
  return screen.findByRole('list', { name: 'Processes' });
};

const params = (calls: { params?: unknown }[]): unknown[] => calls.map((c) => c.params);

describe('the processes indicator', () => {
  it('counts the running processes of every machine', async () => {
    const env = await setupTwoMachines({
      configure: (s) => (s.handlers['processes.all'] = () => ({ runs: [run({ runId: 'a' })] })),
      configureRemote: (s) =>
        (s.handlers['processes.all'] = () => ({ runs: [run({ runId: 'b', key: 'k2' })] })),
    });
    render(ProcessesIndicator, { context: env.context });
    const pill = await screen.findByRole('button', { name: '▶ 2 processes' });
    expect(pill.dataset.failed).toBeUndefined();
  });

  it('says "1 process" for one', async () => {
    const env = await setup((s) => (s.handlers['processes.all'] = () => ({ runs: [run()] })));
    render(ProcessesIndicator, { context: env.context });
    expect(await screen.findByRole('button', { name: '▶ 1 process' })).toBeTruthy();
  });

  it('a crashed run alone shows the pill in red, and ✕ dismisses it', async () => {
    const env = await setup((s) => {
      s.handlers['processes.all'] = () => ({ runs: [failedRun()] });
      s.handlers['processes.dismiss'] = () => ({});
    });
    render(ProcessesIndicator, { context: env.context });
    const pill = await screen.findByRole('button', { name: '▶ 1 process' });
    expect(pill.dataset.failed).toBe('true');
    const u = user();
    const list = await openList(u, '▶ 1 process');
    expect(within(list).getByText(/exited 1/)).toBeTruthy();
    expect(within(list).queryByRole('button', { name: 'Stop dev' })).toBeNull();
    await u.click(within(list).getByRole('button', { name: 'Dismiss dev' }));
    await waitFor(() =>
      expect(params(env.server.calls('processes.dismiss'))).toEqual([{ runId: 'r1' }]),
    );
  });

  it('a crashed run started again: one row, no longer red', async () => {
    const env = await setup((s) => {
      s.handlers['processes.all'] = () => ({ runs: [failedRun()] });
    });
    render(ProcessesIndicator, { context: env.context });
    const pill = await screen.findByRole('button', { name: '▶ 1 process' });
    expect(pill.dataset.failed).toBe('true');
    // Start again: the service drops the crashed run and says only that the new one runs.
    env.server.push('process.run', run({ runId: 'r2', startedAt: Date.now() }));
    await waitFor(() => expect(pill.dataset.failed).toBeUndefined());
    expect(pill.textContent).toBe('▶ 1 process');
    const list = await openList(user(), '▶ 1 process');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByRole('button', { name: 'Stop dev' })).toBeTruthy();
  });

  it('renders nothing with no runs, or only quietly ended ones', async () => {
    const env = await setup(
      (s) =>
        (s.handlers['processes.all'] = () => ({
          runs: [run({ state: 'ended', endReason: 'stopped', exitCode: null, endedAt: 1 })],
        })),
    );
    const view = render(ProcessesIndicator, { context: env.context });
    await waitFor(() => expect(env.app.scopes.local().processes.runs).toHaveLength(1));
    expect(view.container.querySelector('button')).toBeNull();
    env.app.scopes.local().processes.runs = [];
    await Promise.resolve();
    expect(view.container.querySelector('button')).toBeNull();
  });

  it('lists name, project, machine, uptime and port, with restart and stop', async () => {
    const env = await setupTwoMachines({
      configureRemote: (s) => {
        s.handlers['processes.all'] = () => ({ runs: [run({ runFolder: '/work/infra/web' })] });
        s.handlers['projects.list'] = () => [project('p2', 'infra')];
        s.handlers['processes.stop'] = () => ({});
        s.handlers['processes.restart'] = () => run({ runId: 'r2' });
      },
    });
    render(ProcessesIndicator, { context: env.context });
    const u = user();
    const list = await openList(u, '▶ 1 process');
    const row = within(list).getAllByRole('listitem')[0]!;
    await waitFor(() => expect(row.textContent).toContain('infra'));
    expect(row.textContent).toContain('dev');
    expect(row.textContent).toContain('Ubuntu PC');
    expect(row.textContent).toContain('12m');
    expect(row.textContent).toContain(':5173');
    await u.click(within(row).getByRole('button', { name: 'Stop dev' }));
    await waitFor(() =>
      expect(params(env.remote.calls('processes.stop'))).toEqual([{ runId: 'r1' }]),
    );
    await u.click(within(row).getByRole('button', { name: 'Restart dev' }));
    await waitFor(() =>
      expect(env.remote.calls('processes.restart')[0]?.params).toMatchObject({ runId: 'r1' }),
    );
  });

  it("a row opens the newest chat whose folder holds the run's, with its output tab", async () => {
    const env = await setup((s) => {
      s.handlers['processes.all'] = () => ({ runs: [run({ runFolder: '/work/alpha/web' })] });
      s.handlers['projects.list'] = () => [project('p1', 'alpha')];
      s.handlers['sessions.list'] = (p: unknown) =>
        (p as { place: { kind: string } }).place.kind === 'project'
          ? {
              items: [
                summary('old', { cwd: '/work/alpha', lastActivity: 1_000 }),
                summary('new', { cwd: '/work/alpha', lastActivity: 5_000 }),
                // Newer, but its folder doesn't hold the run's.
                summary('api', { cwd: '/work/alpha/api', lastActivity: 9_000 }),
              ],
            }
          : { items: [] };
    });
    await waitFor(() => expect(env.app.places.projects).toHaveLength(1));
    const openTab = vi.spyOn(env.app.tabs, 'openTab');
    render(ProcessesIndicator, { context: env.context });
    const u = user();
    const list = await openList(u, '▶ 1 process');
    await u.click(within(list).getByRole('button', { name: /^dev/ }));
    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith({ machineId: LOCAL, sessionId: 'new' }),
    );
    const tabs = env.app.workspaces.of(`${LOCAL}/new`).tabs;
    expect(tabs).toContainEqual({
      id: 'process:k1',
      kind: 'process',
      key: 'k1',
      name: 'dev',
      folder: 'web',
      entry: ENTRY,
    });
    // The list closes.
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Processes' })).toBeNull());
  });

  it("a worktree's run, beside its repository, opens the worktree's chat and names the project", async () => {
    const env = await setup((s) => {
      s.handlers['processes.all'] = () => ({ runs: [run({ runFolder: '/work/alpha-wt/feat' })] });
      s.handlers['projects.list'] = () => [project('p1', 'alpha')];
      // The service lists a worktree's chats under its repository's project.
      s.handlers['sessions.list'] = (p: unknown) =>
        (p as { place: { kind: string } }).place.kind === 'active'
          ? {
              items: [
                summary('main', { cwd: '/work/alpha', lastActivity: 9_000 }),
                summary('wt', { cwd: '/work/alpha-wt/feat', lastActivity: 5_000 }),
              ],
            }
          : { items: [] };
    });
    await waitFor(() => expect(env.app.places.projects).toHaveLength(1));
    const openTab = vi.spyOn(env.app.tabs, 'openTab');
    render(ProcessesIndicator, { context: env.context });
    const u = user();
    const list = await openList(u, '▶ 1 process');
    const row = within(list).getAllByRole('listitem')[0]!;
    await waitFor(() => expect(row.textContent).toContain('alpha'));
    expect(row.textContent).not.toContain('feat');
    await u.click(within(list).getByRole('button', { name: /^dev/ }));
    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith({ machineId: LOCAL, sessionId: 'wt' }),
    );
    expect(env.app.workspaces.of(`${LOCAL}/wt`).tabs).toContainEqual(
      expect.objectContaining({ id: 'process:k1', folder: '' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('with no chat of its folder, a row shows the output in a dialog', async () => {
    const env = await setup((s) => {
      s.handlers['processes.all'] = () => ({ runs: [run({ runFolder: '/elsewhere' })] });
      s.handlers['processes.get'] = () => ({ run: run(), output: 'ready\r\n', offset: 0 });
      s.handlers['processes.unwatch'] = () => ({});
    });
    const openTab = vi.spyOn(env.app.tabs, 'openTab');
    render(ProcessesIndicator, { context: env.context });
    const u = user();
    const list = await openList(u, '▶ 1 process');
    await u.click(within(list).getByRole('button', { name: /^dev/ }));
    const dialog = await screen.findByRole('dialog', { name: 'dev' });
    expect(within(dialog).getByTestId('process-header').textContent).toContain('pnpm run dev');
    // No chat: nothing to start again or add to.
    expect(within(dialog).queryByRole('button', { name: 'Add recent output' })).toBeNull();
    expect(openTab).not.toHaveBeenCalled();
  });

  it('sits in the bottom strip', async () => {
    const env = await setup((s) => (s.handlers['processes.all'] = () => ({ runs: [run()] })));
    render(AgentsStrip, { context: env.context });
    expect(await screen.findByRole('button', { name: '▶ 1 process' })).toBeTruthy();
  });

  it("leaves out a machine that's away", async () => {
    const env = await setupTwoMachines({
      configureRemote: (s) => (s.handlers['processes.all'] = () => ({ runs: [run()] })),
    });
    render(ProcessesIndicator, { context: env.context });
    await screen.findByRole('button', { name: '▶ 1 process' });
    env.remote.drop();
    await waitFor(() => expect(env.app.machines.get(M1)?.status).not.toBe('on'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /process/ })).toBeNull());
  });
});

describe('folderIn', () => {
  it("is the run folder relative to the chat's, or null outside it", () => {
    expect(folderIn('/w/app', '/w/app', false)).toBe('');
    expect(folderIn('/w/app', '/w/app/web/ui', false)).toBe('web/ui');
    expect(folderIn('/w/app/', '/w/app/web', false)).toBe('web');
    expect(folderIn('/w/app', '/w/apple', false)).toBeNull();
    expect(folderIn('/w/App', '/w/app/web', false)).toBeNull();
    expect(folderIn('/', '/w', false)).toBe('w');
  });

  it('on Windows, ignores case and takes either separator', () => {
    expect(folderIn('C:\\Work\\App', 'c:\\work\\app\\Web', true)).toBe('Web');
    expect(folderIn('C:/Work/App', 'C:\\Work\\App', true)).toBe('');
    expect(folderIn('C:\\Work\\App', 'C:\\Work\\Apple', true)).toBeNull();
  });
});
