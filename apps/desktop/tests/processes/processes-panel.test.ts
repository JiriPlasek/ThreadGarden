import {
  PROCESS_ERRORS,
  SHELL_DEFAULT_SIZE,
  type ProcessList,
  type ProcessRun,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { fakeApi } from '../files/fake-api';
import ProcessesPanel from '../../src/lib/components/processes/ProcessesPanel.svelte';
import { RequestError } from '../../src/lib/service/client';
import { ProcessesState } from '../../src/lib/state/processes.svelte';
import type { MachineScope } from '../../src/lib/state/scope';
import { workspaces, type ProcessTabSpec } from '../../src/lib/state/workspaces.svelte';

const DEV = { kind: 'script', file: 'package.json', name: 'dev' } as const;

const run = (over: Partial<ProcessList['runs'][number]> = {}): ProcessList['runs'][number] => ({
  runId: 'r1',
  key: 'k-dev',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/w',
  folder: '',
  entry: DEV,
  cols: 80,
  rows: 24,
  startedAt: Date.now() - 12 * 60_000,
  state: 'running',
  port: 5173,
  ...over,
});

const LIST: ProcessList = {
  entries: [
    { kind: 'script', source: 'npm', file: 'package.json', name: 'dev', command: 'pnpm run dev' },
    {
      kind: 'script',
      source: 'npm',
      file: 'package.json',
      name: 'build',
      command: 'pnpm run build',
    },
    { kind: 'saved', id: 'c1', name: 'compose', command: 'docker compose up' },
  ],
  notes: [],
  runs: [],
};

const mount = async (
  o: {
    list?: ProcessList;
    away?: boolean;
    supported?: boolean;
    handlers?: Record<string, (p: Record<string, unknown>) => unknown>;
  } = {},
) => {
  let list = o.list ?? LIST;
  const f = fakeApi({
    'processes.all': () => ({ runs: list.runs }),
    'processes.list': () => list,
    'processes.start': (p) =>
      ({
        ...run({ runId: 'r9', key: `k-${(p.entry as { name?: string }).name}` }),
        name: (p.entry as { name?: string }).name ?? 'compose',
        entry: p.entry,
      }) as ProcessRun,
    'processes.stop': () => ({}),
    'processes.dismiss': () => ({}),
    'processes.restart': () => run({ runId: 'r2' }),
    'processes.saveCommand': (p) => ({
      kind: 'saved',
      id: 'c2',
      name: p.name,
      command: p.command,
    }),
    'processes.deleteCommand': () => ({}),
    ...o.handlers,
  });
  const processes = new ProcessesState();
  processes.init(f.api);
  const scope = { machineId: 'pc', api: f.api, processes } as unknown as MachineScope;
  const onOpenRun = vi.fn<(t: ProcessTabSpec) => void>();
  const onClose = vi.fn();
  const view = render(ProcessesPanel, {
    scope,
    sessionId: 's1',
    machineName: 'wobble',
    away: o.away ?? false,
    supported: o.supported ?? true,
    onOpenRun,
    onClose,
  });
  return {
    ...view,
    ...f,
    processes,
    onOpenRun,
    onClose,
    setList: (l: ProcessList) => (list = l),
    user: userEvent.setup({ pointerEventsCheck: 0 }),
  };
};

const section = (name: string) => screen.getByRole('list', { name });

describe('ProcessesPanel', () => {
  it('lets this folder opt in and follows access changes from another device', async () => {
    let enabled = false;
    const { user, calls, emit } = await mount({
      handlers: {
        'processes.list': () => ({ ...LIST, agentAccess: enabled }),
        'processes.setAgentAccess': (p) => {
          enabled = p.enabled === true;
          return {};
        },
      },
    });
    const toggle = await screen.findByRole('switch', { name: 'Agent requests' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(calls('processes.setAgentAccess')).toEqual([{ sessionId: 's1', enabled: true }]);
    enabled = false;
    emit('processes.changed', {});
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
  });

  it('leaves agent requests off if the machine refuses the change', async () => {
    const { user } = await mount({
      list: { ...LIST, agentAccess: false },
      handlers: {
        'processes.setAgentAccess': () => {
          throw new Error('Try later.');
        },
      },
    });
    const toggle = await screen.findByRole('switch', { name: 'Agent requests' });
    await user.click(toggle);
    await screen.findByText('Try later.');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('hides the switch when a machine has no agent controls', async () => {
    await mount();
    await screen.findByRole('button', { name: 'Run dev' });
    expect(screen.queryByRole('switch', { name: 'Agent requests' })).toBeNull();
  });

  it("lists a source file's scripts and the saved commands, and ▶ starts one and opens its tab", async () => {
    const { user, calls, onOpenRun } = await mount();
    await waitFor(() => expect(section('package.json')).toBeTruthy());
    expect(screen.getByRole('region', { name: 'Processes' })).toBeTruthy();
    expect(within(section('package.json')).getByRole('button', { name: 'Run dev' })).toBeTruthy();
    expect(within(section('package.json')).getByRole('button', { name: 'Run build' })).toBeTruthy();
    expect(within(section('Saved')).getByRole('button', { name: 'Run compose' })).toBeTruthy();
    expect(section('Saved').textContent).toContain('docker compose up');
    expect(screen.queryByRole('list', { name: 'Running' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Run dev' }));
    await waitFor(() => expect(onOpenRun).toHaveBeenCalled());
    expect(calls('processes.start')).toEqual([
      { sessionId: 's1', folder: '', entry: DEV, ...SHELL_DEFAULT_SIZE },
    ]);
    expect(onOpenRun).toHaveBeenCalledWith({
      kind: 'process',
      key: 'k-dev',
      name: 'dev',
      folder: '',
      entry: DEV,
    });
  });

  it('shows live runs under Running (a nested one with its folder) and ended ones under Finished', async () => {
    const failed = run({
      runId: 'r3',
      key: 'k-test',
      name: 'test',
      command: 'pnpm run test',
      entry: { kind: 'script', file: 'package.json', name: 'test' },
      state: 'ended',
      endReason: 'exit',
      exitCode: 1,
      endedAt: Date.now() - 2 * 60_000,
      port: undefined,
    });
    const nested = run({
      runId: 'r4',
      key: 'k-web',
      name: 'web',
      command: 'pnpm run web',
      runFolder: '/w/apps/site',
      folder: 'apps/site',
      entry: { kind: 'script', file: 'package.json', name: 'web' },
      port: undefined,
    });
    const { user, calls, onOpenRun } = await mount({
      list: { ...LIST, runs: [run(), failed, nested] },
    });
    const running = await waitFor(() => section('Running'));
    expect(running.textContent).toContain('pnpm run dev');
    expect(running.textContent).toContain(':5173');
    expect(running.textContent).toContain('12m');
    const finished = section('Finished');
    expect(finished.textContent).toMatch(/exited 1 · 2m ago/);
    expect(within(running).queryByRole('button', { name: /test/ })).toBeNull();
    expect(within(finished).queryByRole('button', { name: /dev|web/ })).toBeNull();
    expect(running.textContent).toContain('apps/site');
    // A script with a run here shows under Running only.
    expect(within(section('package.json')).queryByRole('button', { name: 'Run dev' })).toBeNull();
    expect(within(section('package.json')).getByRole('button', { name: 'Run build' })).toBeTruthy();

    await user.click(within(running).getByRole('button', { name: 'Stop dev' }));
    expect(calls('processes.stop')).toEqual([{ runId: 'r1' }]);
    await user.click(within(running).getByRole('button', { name: 'Restart dev' }));
    expect(calls('processes.restart')).toEqual([{ runId: 'r1', ...SHELL_DEFAULT_SIZE }]);
    await user.click(within(finished).getByRole('button', { name: 'Dismiss test' }));
    expect(calls('processes.dismiss')).toEqual([{ runId: 'r3' }]);

    await user.click(within(running).getByRole('button', { name: /^web/ }));
    expect(onOpenRun).toHaveBeenLastCalledWith({
      kind: 'process',
      key: 'k-web',
      name: 'web',
      folder: 'apps/site',
      entry: { kind: 'script', file: 'package.json', name: 'web' },
    });

    // Start again: in the run's own folder.
    await user.click(within(finished).getByRole('button', { name: 'Start test again' }));
    await waitFor(() => expect(calls('processes.start')).toHaveLength(1));
    expect(calls('processes.start')[0]).toMatchObject({
      sessionId: 's1',
      folder: '',
      entry: { kind: 'script', file: 'package.json', name: 'test' },
    });
  });

  it('a stopped script leaves Running for Finished, and is back among the scripts', async () => {
    const { emit } = await mount({ list: { ...LIST, runs: [run()] } });
    await waitFor(() => section('Running'));
    expect(within(section('package.json')).queryByRole('button', { name: 'Run dev' })).toBeNull();
    emit('process.run', run({ state: 'ended', endReason: 'stopped', endedAt: Date.now() }));
    await waitFor(() => expect(section('Finished').textContent).toContain('stopped · just now'));
    expect(screen.queryByRole('list', { name: 'Running' })).toBeNull();
    expect(within(section('package.json')).getByRole('button', { name: 'Run dev' })).toBeTruthy();
  });

  describe('the filter', () => {
    const script = (name: string) =>
      ({
        kind: 'script',
        source: 'npm',
        file: 'package.json',
        name,
        command: `pnpm run ${name}`,
      }) as const;
    const MANY: ProcessList = {
      ...LIST,
      entries: [...LIST.entries, script('build:web'), script('dev:web:no-open')],
      runs: [run()],
    };
    const names = (list: string) =>
      within(section(list))
        .getAllByRole('button', { name: /^Run / })
        .map((b) => b.getAttribute('aria-label'));

    it('keeps the names with every word typed, in any order and case', async () => {
      const { user } = await mount({ list: MANY });
      const field = await screen.findByRole('searchbox', { name: 'Filter processes by name' });
      await user.type(field, 'web');
      expect(names('package.json')).toEqual(['Run build:web', 'Run dev:web:no-open']);
      // Sections without a match go, with "Add command".
      expect(screen.getAllByRole('list')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Add command' })).toBeNull();
      await user.type(field, ' DEV');
      expect(names('package.json')).toEqual(['Run dev:web:no-open']);
    });

    it('finds running processes, and saved commands by their command line too', async () => {
      const { user } = await mount({ list: MANY });
      const field = await screen.findByRole('searchbox');
      await user.type(field, 'docker');
      expect(names('Saved')).toEqual(['Run compose']);
      await user.clear(field);
      await user.type(field, 'dev');
      expect(section('Running').textContent).toContain('dev');
    });

    it('says when nothing matches; Escape clears it first', async () => {
      const { user } = await mount({ list: MANY });
      const field = (await screen.findByRole('searchbox')) as HTMLInputElement;
      await user.type(field, 'nope');
      expect(screen.getByRole('status').textContent).toBe('No processes match.');
      await user.keyboard('{Escape}');
      expect(field.value).toBe('');
      expect(section('package.json')).toBeTruthy();
    });

    it('Escape in a drawer clears the filter, then closes the drawer', async () => {
      const { user, onClose, rerender } = await mount({ list: MANY });
      await rerender({ overlay: true });
      await user.type(await screen.findByRole('searchbox'), 'web');
      await user.keyboard('{Escape}');
      expect(onClose).not.toHaveBeenCalled();
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it('puts the saved commands before the scripts: a long package.json never buries them', async () => {
    await mount({ list: { ...LIST, runs: [run()] } });
    await waitFor(() => section('Running'));
    expect(screen.getAllByRole('list').map((l) => l.getAttribute('aria-label'))).toEqual([
      'Running',
      'Saved',
      'package.json',
    ]);
  });

  it("a file that couldn't be read says so", async () => {
    await mount({
      list: { ...LIST, notes: [{ file: 'Makefile', message: "Couldn't read Makefile" }] },
    });
    expect(await screen.findByText("Couldn't read Makefile")).toBeTruthy();
  });

  it('the add form wants a name, and says when the name is taken', async () => {
    const { user, calls } = await mount({
      handlers: {
        'processes.saveCommand': () => {
          throw new RequestError(PROCESS_ERRORS.nameTaken, 'taken');
        },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Add command' }));
    await user.type(screen.getByRole('textbox', { name: 'Command' }), 'docker compose up');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert').textContent).toMatch(/name/i);
    expect(calls('processes.saveCommand')).toEqual([]);

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'compose');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('compose is already a command here.'),
    );
    expect(calls('processes.saveCommand')).toEqual([
      { sessionId: 's1', name: 'compose', command: 'docker compose up' },
    ]);
  });

  it('adds and edits a saved command', async () => {
    const { user, calls } = await mount();
    await user.click(await screen.findByRole('button', { name: 'Add command' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'logs');
    await user.type(screen.getByRole('textbox', { name: 'Command' }), 'docker compose logs -f');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull());
    expect(calls('processes.saveCommand')).toEqual([
      { sessionId: 's1', name: 'logs', command: 'docker compose logs -f' },
    ]);

    await user.click(screen.getByRole('button', { name: 'Edit compose' }));
    const command = screen.getByRole('textbox', { name: 'Command' }) as HTMLInputElement;
    expect(command.value).toBe('docker compose up');
    await user.clear(command);
    await user.type(command, 'docker compose up -d');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls('processes.saveCommand')).toHaveLength(2));
    expect(calls('processes.saveCommand')[1]).toEqual({
      sessionId: 's1',
      id: 'c1',
      name: 'compose',
      command: 'docker compose up -d',
    });
  });

  it("deleting a running saved command shows the service's answer", async () => {
    const { user, calls } = await mount({
      handlers: {
        'processes.deleteCommand': () => {
          throw new RequestError('INVALID_PARAMS', 'Stop compose first.');
        },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Delete compose' }));
    expect(calls('processes.deleteCommand')).toEqual([{ sessionId: 's1', id: 'c1' }]);
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Stop compose first.'),
    );
  });

  it('lists again when the list changes on the service', async () => {
    const { calls, emit, setList } = await mount();
    await waitFor(() => expect(calls('processes.list')).toHaveLength(1));
    setList({
      ...LIST,
      entries: [
        ...LIST.entries,
        { kind: 'saved', id: 'c3', name: 'db', command: 'docker compose up db' },
      ],
    });
    emit('processes.changed', {});
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run db' })).toBeTruthy());
  });

  it('watches the config files while it shows, and lists again when one changes', async () => {
    const { calls, setList, unmount } = await mount();
    await waitFor(() => expect(calls('processes.list')).toHaveLength(1));
    const workspace = workspaces.of('pc/s1');
    expect(workspace.listed()).toEqual(expect.arrayContaining(['package.json', 'Makefile']));
    setList({
      ...LIST,
      entries: [
        ...LIST.entries,
        {
          kind: 'script',
          source: 'make',
          file: 'Makefile',
          name: 'release',
          command: 'make release',
        },
      ],
    });
    workspace.diskChanged('Makefile', 'v1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run release' })).toBeTruthy());
    unmount();
    expect(workspace.listed()).toEqual([]);
  });

  it('an away machine: only that it is off', async () => {
    const { calls } = await mount({ away: true });
    expect(screen.getByRole('status').textContent).toBe('wobble is off.');
    expect(calls('processes.list')).toEqual([]);
  });

  it("an away machine whose capabilities aren't known: that it is off, not to update it", async () => {
    const { calls } = await mount({ away: true, supported: false });
    expect(screen.getAllByRole('status').map((e) => e.textContent)).toEqual(['wobble is off.']);
    expect(screen.queryByText(/Update Threadgarden/)).toBeNull();
    expect(calls('processes.list')).toEqual([]);
  });

  it('a machine without processes: the update line', async () => {
    const { calls } = await mount({ supported: false });
    expect(screen.getByRole('status').textContent).toBe(
      'Update Threadgarden on wobble for Processes.',
    );
    expect(calls('processes.list')).toEqual([]);
  });

  it('Hide processes closes it', async () => {
    const { user, onClose } = await mount();
    await user.click(screen.getByRole('button', { name: 'Hide processes' }));
    expect(onClose).toHaveBeenCalled();
  });
});
