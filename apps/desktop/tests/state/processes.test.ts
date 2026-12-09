import { PROCESSES_CAPABILITY, PROTOCOL_VERSION, type ProcessRun } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { ProcessesState } from '../../src/lib/state/processes.svelte';
import { FakeServer } from '../service/fake-ws';

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: 'r1',
  key: 'k1',
  name: 'dev',
  command: 'pnpm dev',
  runFolder: '/w',
  entry: { kind: 'script', file: 'package.json', name: 'dev' },
  cols: 100,
  rows: 24,
  startedAt: 1000,
  state: 'running',
  ...over,
});

let server: FakeServer;
let client: ServiceClient;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  server = new FakeServer();
  server.handlers.hello = () => ({
    serviceVersion: '0.1.0',
    protocolVersion: PROTOCOL_VERSION,
    machine: {
      id: 'm',
      name: 'wobble',
      platform: 'linux',
      headless: false,
      home: '/h',
      capabilities: [PROCESSES_CAPABILITY],
    },
  });
  client = new ServiceClient({ WebSocketImpl: server.Impl });
  const p = client.connect('ws://x:1', 't');
  await flush();
  await p;
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

const setup = async (runs: ProcessRun[] = []) => {
  server.handlers['processes.all'] = () => ({ runs });
  const state = new ProcessesState();
  state.init(client);
  await flush();
  return state;
};

describe('ProcessesState', () => {
  it('refresh fills runs, and running and failed follow them', async () => {
    const state = await setup([
      run(),
      run({ runId: 'r2', key: 'k2', state: 'ended', endReason: 'exit', exitCode: 1 }),
      run({ runId: 'r3', key: 'k3', state: 'ended', endReason: 'exit', exitCode: 0 }),
      run({ runId: 'r4', key: 'k4', state: 'ended', endReason: 'stopped', exitCode: null }),
    ]);
    expect(state.runs.map((r) => r.runId)).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(state.running.map((r) => r.runId)).toEqual(['r1']);
    expect(state.failed.map((r) => r.runId)).toEqual(['r2']);
  });

  it('process.run appends a new run and replaces a known one', async () => {
    const state = await setup([run()]);
    const before = state.listVersion;
    server.push('process.run', run({ runId: 'r2', key: 'k2' }));
    await flush();
    expect(state.runs).toHaveLength(2);
    server.push('process.run', run({ state: 'ended', endReason: 'exit', exitCode: 2 }));
    await flush();
    expect(state.runs).toHaveLength(2);
    expect(state.runs[0]!.state).toBe('ended');
    expect(state.failed).toHaveLength(1);
    expect(state.listVersion).toBeGreaterThan(before);
  });

  it('a new run of a key replaces the older one, and forgets its output', async () => {
    const failed = run({ state: 'ended', endReason: 'exit', exitCode: 1 });
    const state = await setup([failed]);
    server.handlers['processes.get'] = () => ({ run: failed, output: 'boom', offset: 0 });
    server.handlers['processes.unwatch'] = () => ({});
    const old = state.hold('r1');
    await flush();
    expect(state.failed).toHaveLength(1);
    // Start again: the service drops r1 and says only that r2 runs.
    server.push('process.run', run({ runId: 'r2', startedAt: 2000 }));
    await flush();
    expect(state.runs.map((r) => r.runId)).toEqual(['r2']);
    expect(state.failed).toEqual([]);
    expect(state.running.map((r) => r.runId)).toEqual(['r2']);
    // r1's output is no longer kept: its later output goes nowhere, its release asks nothing.
    server.push('process.output', { runId: 'r1', offset: 4, data: '!' });
    await flush();
    expect(old.text()).toBe('boom');
    state.release('r1');
    await flush();
    expect(server.calls('processes.unwatch')).toHaveLength(0);
    // Held again, it is a fresh hold.
    expect(state.hold('r1')).not.toBe(old);
  });

  it("an older run's late news never replaces the newer run of its key", async () => {
    const state = await setup([run({ runId: 'r2', startedAt: 2000 })]);
    server.push('process.run', run({ startedAt: 1000, state: 'ended', exitCode: 1 }));
    await flush();
    expect(state.runs.map((r) => r.runId)).toEqual(['r2']);
    // A late read of it (a held run's processes.get) neither.
    server.handlers['processes.get'] = () => ({
      run: run({ startedAt: 1000 }),
      output: '',
      offset: 0,
    });
    state.hold('r1');
    await flush();
    expect(state.runs.map((r) => r.runId)).toEqual(['r2']);
  });

  it('a process.run that only changes the size lists nothing again; a new run, state or port does', async () => {
    const state = await setup([run({ port: undefined })]);
    const v0 = state.listVersion;
    server.push('process.run', run({ port: undefined, cols: 120, rows: 40 }));
    await flush();
    expect(state.runs[0]!.cols).toBe(120);
    expect(state.listVersion).toBe(v0);
    server.push('process.run', run({ port: 5173, url: 'http://localhost:5173/' }));
    await flush();
    expect(state.listVersion).toBe(v0 + 1);
    server.push(
      'process.run',
      run({ port: 5173, url: 'http://localhost:5173/', state: 'stopping' }),
    );
    await flush();
    expect(state.listVersion).toBe(v0 + 2);
    server.push('process.run', run({ runId: 'r2', key: 'k2' }));
    await flush();
    expect(state.listVersion).toBe(v0 + 3);
  });

  it("asks only a machine whose hello lists processes; the phone's core is never asked", async () => {
    const hello = (capabilities: string[] | null) => () => ({
      serviceVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      ...(capabilities
        ? {
            machine: {
              id: 'm',
              name: 'wobble',
              platform: 'linux',
              headless: false,
              home: '/h',
              capabilities,
            },
          }
        : {}),
    });
    const connect = async (h: ReturnType<typeof hello>) => {
      const s = new FakeServer();
      s.handlers.hello = h;
      s.handlers['processes.all'] = () => ({ runs: [run()] });
      const c = new ServiceClient({ WebSocketImpl: s.Impl });
      const p = c.connect('ws://x:1', 't');
      await flush();
      await p;
      const state = new ProcessesState();
      state.init(c);
      await flush();
      return { s, c, state };
    };
    const older = await connect(hello(['remote']));
    expect(older.s.calls('processes.all')).toHaveLength(0);
    expect(older.state.runs).toEqual([]);
    await older.state.refresh();
    expect(older.s.calls('processes.all')).toHaveLength(0);
    older.c.close();
    // The phone's core says no capabilities.
    const core = await connect(hello([]));
    expect(core.s.calls('processes.all')).toHaveLength(0);
    core.c.close();
    const newer = await connect(hello(['remote', PROCESSES_CAPABILITY]));
    expect(newer.s.calls('processes.all')).toHaveLength(1);
    expect(newer.state.runs).toHaveLength(1);
    newer.c.close();
  });

  it('latest returns the newest run of a key', async () => {
    const state = await setup([
      run({ runId: 'a', startedAt: 1 }),
      run({ runId: 'b', startedAt: 5 }),
      run({ runId: 'c', key: 'other', startedAt: 9 }),
    ]);
    expect(state.latest('k1')?.runId).toBe('b');
    expect(state.latest('none')).toBeUndefined();
  });

  it('hold twice and release once keeps watching; the last release unwatches', async () => {
    const state = await setup([run()]);
    server.handlers['processes.get'] = () => ({ run: run(), output: 'hello', offset: 0 });
    server.handlers['processes.unwatch'] = () => ({});
    const a = state.hold('r1');
    const b = state.hold('r1');
    expect(b).toBe(a);
    await flush();
    expect(server.calls('processes.get')).toHaveLength(1);
    expect(a.text()).toBe('hello');
    server.push('process.output', { runId: 'r1', offset: 5, data: '!' });
    await flush();
    expect(a.text()).toBe('hello!');
    state.release('r1');
    await flush();
    expect(server.calls('processes.unwatch')).toHaveLength(0);
    state.release('r1');
    await flush();
    expect(server.calls('processes.unwatch')).toHaveLength(1);
  });

  it('release of a run the service forgot does not throw', async () => {
    const state = await setup();
    server.handlers['processes.get'] = () => ({ run: run(), output: '', offset: 0 });
    state.hold('r1');
    await flush();
    state.release('r1');
    await flush();
    expect(server.calls('processes.unwatch')).toHaveLength(1);
  });

  it('a gap asks for processes.get once', async () => {
    const state = await setup();
    server.handlers['processes.get'] = () => ({ run: run(), output: 'ab', offset: 0 });
    const out = state.hold('r1');
    await flush();
    server.handlers['processes.get'] = () => ({ run: run(), output: 'abcdefgh', offset: 0 });
    server.push('process.output', { runId: 'r1', offset: 5, data: 'fg' });
    server.push('process.output', { runId: 'r1', offset: 7, data: 'h' });
    await flush();
    expect(server.calls('processes.get')).toHaveLength(2);
    expect(out.text()).toBe('abcdefgh');
  });

  it('output of a run nobody holds is ignored', async () => {
    await setup();
    server.push('process.output', { runId: 'zz', offset: 0, data: 'x' });
    await flush();
    expect(server.calls('processes.get')).toHaveLength(0);
  });

  it('METHOD_NOT_FOUND on processes.all leaves runs empty', async () => {
    delete server.handlers['processes.all'];
    const state = new ProcessesState();
    state.init(client);
    await flush();
    await expect(state.refresh()).resolves.toBeUndefined();
    expect(state.runs).toEqual([]);
  });

  it('processes.changed re-fetches all and bumps listVersion', async () => {
    const state = await setup();
    const before = state.listVersion;
    server.handlers['processes.all'] = () => ({ runs: [run()] });
    server.push('processes.changed', {});
    await flush();
    expect(state.runs).toHaveLength(1);
    expect(state.listVersion).toBeGreaterThan(before);
  });

  it('a reconnect refreshes all and re-gets every held run', async () => {
    const state = await setup();
    server.handlers['processes.get'] = () => ({ run: run(), output: 'x', offset: 0 });
    state.hold('r1');
    await flush();
    server.handlers['processes.get'] = () => ({ run: run(), output: 'xyz', offset: 0 });
    const allBefore = server.calls('processes.all').length;
    server.drop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.calls('processes.all').length).toBeGreaterThan(allBefore);
    expect(server.calls('processes.get').length).toBeGreaterThanOrEqual(2);
  });

  it('start, stop, restart, dismiss, input and resize send their requests', async () => {
    const state = await setup();
    server.handlers['processes.start'] = () => run();
    server.handlers['processes.restart'] = () => run({ runId: 'r2' });
    for (const m of ['stop', 'dismiss', 'input', 'resize']) {
      server.handlers[`processes.${m}`] = () => ({});
    }
    const entry = { kind: 'saved', id: 'c' } as const;
    expect((await state.start('s', '', entry, { cols: 80, rows: 20 })).runId).toBe('r1');
    expect(state.runs.map((r) => r.runId)).toContain('r1');
    expect((await state.restart('r1', { cols: 80, rows: 20 })).runId).toBe('r2');
    await state.stop('r1');
    await state.dismiss('r1');
    await state.input('r1', 'a');
    await state.resize('r1', { cols: 1, rows: 2 });
    expect(server.calls('processes.input')[0]!.params).toEqual({ runId: 'r1', data: 'a' });
  });
});
