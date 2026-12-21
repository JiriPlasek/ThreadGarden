import type { OutputSnippet, ProcessRun } from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { ILinkHandler } from '@xterm/xterm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatFiles } from '../../src/lib/components/chat/files-context';
import { terms } from '../chat/fake-xterm';
import { fakeApi } from '../files/fake-api';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));
const opened = vi.hoisted(() => [] as string[]);
vi.mock('../../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native')>()),
  openExternal: async (url: string) => {
    opened.push(url);
    return true;
  },
}));

/** The chat's files the tab sees (none: outside a chat). */
const chat = vi.hoisted(() => ({ files: undefined as ChatFiles | undefined }));
vi.mock('../../src/lib/components/chat/files-context', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/components/chat/files-context')>()),
  chatFiles: () => chat.files,
}));

import ProcessTab from '../../src/lib/components/processes/ProcessTab.svelte';
import type { MachineScope } from '../../src/lib/state/scope';
import { ProcessesState } from '../../src/lib/state/processes.svelte';
import type { ProcessTabSpec } from '../../src/lib/state/workspaces.svelte';

const ENTRY = { kind: 'script', file: 'package.json', name: 'dev' } as const;

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: 'r1',
  key: 'k1',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/w/app',
  entry: ENTRY,
  cols: 100,
  rows: 24,
  startedAt: Date.now() - 12 * 60_000,
  state: 'running',
  port: 5173,
  url: 'http://localhost:5173/',
  ...over,
});

const OUTPUT =
  '\u001b[32mVITE\u001b[0m ready\r\n➜  Local: \u001b[1mhttp://localhost:5173/\u001b[22m\r\n\r\n';

const tab: ProcessTabSpec = {
  kind: 'process',
  key: 'k1',
  name: 'dev',
  folder: 'app',
  entry: ENTRY,
};

const mount = async (
  runs: ProcessRun[],
  o: { local?: boolean; output?: Record<string, string>; stopFails?: boolean } = {},
) => {
  const f = fakeApi({
    'processes.all': () => ({ runs }),
    'processes.get': (p) => ({
      run: runs.find((r) => r.runId === p.runId) ?? runs[0],
      output: o.output?.[p.runId as string] ?? OUTPUT,
      offset: 0,
    }),
    'processes.unwatch': () => ({}),
    'processes.stop': () => {
      if (o.stopFails) throw new Error("Couldn't stop dev.");
      return {};
    },
    'processes.start': () => run({ runId: 'r2' }),
    'processes.restart': () => run({ runId: 'r2', startedAt: Date.now() }),
    'processes.resize': () => ({}),
    'processes.input': () => ({}),
  });
  const processes = new ProcessesState();
  processes.init(f.api);
  await waitFor(() => expect(processes.runs).toHaveLength(runs.length));
  const scope = { machineId: 'pc', api: f.api, processes } as unknown as MachineScope;
  const onAddToChat = vi.fn<(s: OutputSnippet) => void>();
  const view = render(ProcessTab, {
    scope,
    sessionId: 's1',
    tab,
    machineName: 'wobble',
    local: o.local ?? true,
    onAddToChat,
  });
  return { ...view, ...f, processes, onAddToChat, term: () => terms.at(-1)! };
};

beforeEach(() => {
  terms.length = 0;
  opened.length = 0;
  chat.files = undefined;
});

describe('ProcessTab', () => {
  it('a running run shows its header with the port', async () => {
    await mount([run()]);
    const header = screen.getByTestId('process-header');
    expect(header.textContent).toContain('▶ dev');
    expect(header.textContent).toContain('pnpm run dev');
    expect(header.textContent).toContain('/w/app');
    expect(header.textContent).toContain('wobble');
    // The machine's name stays readable beside its icon.
    expect(
      within(header)
        .getByText(/wobble/)
        .closest('.sr-only'),
    ).toBeNull();
    expect(header.textContent).toContain('12m');
    expect(screen.getByRole('link', { name: /:5173/ })).toBeTruthy();
  });

  it('the port opens in the browser only when the machine is local', async () => {
    const view = await mount([run()]);
    await userEvent.click(screen.getByRole('link', { name: /:5173/ }));
    expect(opened).toEqual(['http://localhost:5173/']);
    view.unmount();
    opened.length = 0;
    await mount([run()], { local: false });
    expect(screen.queryByRole('link', { name: /:5173/ })).toBeNull();
    expect(screen.getByTestId('process-header').textContent).toContain(':5173');
  });

  it('shows the output in the terminal', async () => {
    const { term } = await mount([run()]);
    await waitFor(() => expect(term().written).toContain('ready'));
  });

  it('Stop calls processes.stop', async () => {
    const { calls } = await mount([run()]);
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(calls('processes.stop')).toEqual([{ runId: 'r1' }]);
  });

  it('Restart restarts the run, then holds the new one and lets go of the old', async () => {
    const { calls, processes } = await mount([run()]);
    const release = vi.spyOn(processes, 'release');
    const hold = vi.spyOn(processes, 'hold');
    await userEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(calls('processes.restart')[0]).toMatchObject({ runId: 'r1' });
    await waitFor(() => expect(hold).toHaveBeenCalledWith('r2'));
    expect(release).toHaveBeenCalledWith('r1');
  });

  it('an ended run with code 1 shows its exit and Start again, which starts the entry', async () => {
    const ended = run({ state: 'ended', endReason: 'exit', exitCode: 1, endedAt: Date.now() });
    const { calls } = await mount([ended]);
    expect(screen.getByText(/exited 1/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Start again' }));
    expect(calls('processes.start')[0]).toMatchObject({
      sessionId: 's1',
      folder: 'app',
      entry: ENTRY,
    });
  });

  it('Add recent output adds the last screenful, without ANSI', async () => {
    const { onAddToChat } = await mount([run()]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add recent output' })).toBeTruthy(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add recent output' }));
    expect(onAddToChat).toHaveBeenCalledWith({
      kind: 'output',
      name: 'dev',
      command: 'pnpm run dev',
      folder: 'app',
      text: 'VITE ready\n➜  Local: http://localhost:5173/',
    });
  });

  it('Add recent output keeps the last rows, at most 200', async () => {
    const many = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\r\n');
    const { onAddToChat, term } = await mount([run()], { output: { r1: many } });
    term().rows = 30;
    await userEvent.click(screen.getByRole('button', { name: 'Add recent output' }));
    const text = onAddToChat.mock.calls[0]![0].text.split('\n');
    expect(text).toHaveLength(30);
    expect(text.at(-1)).toBe('line 299');
    term().rows = 500;
    await userEvent.click(screen.getByRole('button', { name: 'Add recent output' }));
    expect(onAddToChat.mock.calls[1]![0].text.split('\n')).toHaveLength(200);
  });

  it('Alt+K adds the selection', async () => {
    const { onAddToChat, term, container } = await mount([run()]);
    term().selection = 'VITE ready\n\n';
    const host = container.querySelector('[data-terminal]')!;
    await fireEvent.keyDown(host, { key: 'k', code: 'KeyK', altKey: true });
    expect(onAddToChat).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'output', name: 'dev', text: 'VITE ready' }),
    );
  });

  it('typing goes to the running process', async () => {
    const { calls, term } = await mount([run()]);
    term().data!('q');
    await waitFor(() => expect(calls('processes.input')).toEqual([{ runId: 'r1', data: 'q' }]));
  });

  it("a run started while the tab showed an ended one is told the tab's size", async () => {
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const ended = run({ state: 'ended', endReason: 'stopped', exitCode: null, endedAt: 1 });
      const { calls, emit } = await mount([ended]);
      // The first fit, while nothing runs: not sent.
      for (const cb of observers) cb();
      expect(calls('processes.resize')).toEqual([]);
      // Started elsewhere (the panel, another device).
      emit('process.run', run({ runId: 'r2', startedAt: Date.now() }));
      await waitFor(() =>
        expect(calls('processes.resize')).toEqual([{ runId: 'r2', cols: 80, rows: 24 }]),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a path that doesn't open says why, apart from Stop's error", async () => {
    const open = vi.fn(async () => "src/a.ts isn't in this chat's folder.");
    chat.files = { available: true, cwd: '/w', open };
    const { term } = await mount([run()], { stopFails: true });
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText("Couldn't stop dev.");
    // An OSC 8 hyperlink to a file of the folder, clicked.
    const link = term().options.linkHandler as ILinkHandler;
    link.activate(new MouseEvent('mouseup', { button: 0 }), 'file:///w/src/a.ts', {
      start: { x: 1, y: 1 },
      end: { x: 8, y: 1 },
    });
    expect(open).toHaveBeenCalledWith({ kind: 'file', path: 'src/a.ts' });
    await screen.findByText("src/a.ts isn't in this chat's folder.");
    expect(screen.getAllByRole('alert').map((a) => a.textContent?.trim())).toEqual([
      "Couldn't stop dev.",
      "src/a.ts isn't in this chat's folder.",
    ]);
  });

  it('closing the tab only lets go of the output', async () => {
    const { unmount, processes, calls } = await mount([run()]);
    const release = vi.spyOn(processes, 'release');
    unmount();
    expect(release).toHaveBeenCalledWith('r1');
    expect(calls('processes.stop')).toEqual([]);
  });
});
