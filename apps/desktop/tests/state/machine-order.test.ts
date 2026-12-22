import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { MachineOrder, ORDER_KEY } from '../../src/lib/state/machine-order.svelte';
import { FakeServer, RpcFail } from '../service/fake-ws';

/** The user's order of their machines on the local service: never lost, never half known. */

let server: FakeServer;
let client: ServiceClient;
const store = new Map<string, unknown>();
const flushAsync = () => vi.advanceTimersByTimeAsync(0);
const writes = () => server.calls('uiState.set').length;

beforeEach(async () => {
  vi.useFakeTimers();
  server = new FakeServer();
  client = new ServiceClient({ WebSocketImpl: server.Impl });
  const p = client.connect('ws://x:1', 't');
  await flushAsync();
  await p;
  store.clear();
  server.handlers['uiState.get'] = (p) => ({
    value: store.get((p as { key: string }).key) ?? null,
  });
  server.handlers['uiState.set'] = (p) => {
    const { key, value } = p as { key: string; value: unknown };
    store.set(key, value);
    return {};
  };
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

/** As they stand when nobody ordered them: This PC, then the service's order. */
const USUAL = ['local', 'm1', 'm2', 'm3'].map((id) => ({ id }));

const made = async (usual = USUAL) => {
  const order = new MachineOrder(() => usual.map((m) => m.id));
  order.init(client);
  const p = order.restore();
  await flushAsync();
  await p;
  return { order, ids: () => order.sort(usual).map((m) => m.id) };
};

describe('the order', () => {
  it('is as today while nobody ordered them', async () => {
    const { order } = await made();
    expect(order.sort(USUAL)).toBe(USUAL);
  });

  it('puts the ordered ones first, the others after them as today', async () => {
    store.set(ORDER_KEY, ['m2', 'local']);
    const { ids } = await made();
    expect(ids()).toEqual(['m2', 'local', 'm1', 'm3']);
  });

  it('moves a machine before another or to the end, and keeps that over a restart', async () => {
    const { order, ids } = await made();
    order.place('m2', 'local');
    expect(ids()).toEqual(['m2', 'local', 'm1', 'm3']);
    order.place('local', null);
    expect(ids()).toEqual(['m2', 'm1', 'm3', 'local']);
    await flushAsync();
    expect(store.get(ORDER_KEY)).toEqual(['m2', 'm1', 'm3', 'local']);
    expect((await made()).ids()).toEqual(['m2', 'm1', 'm3', 'local']);
  });

  it('puts a machine paired later last', async () => {
    const { order } = await made();
    order.place('m2', 'local');
    expect(order.sort([...USUAL, { id: 'new' }]).map((m) => m.id)).toEqual([
      'm2',
      'local',
      'm1',
      'm3',
      'new',
    ]);
  });

  it('keeps the place of one that isn’t listed now', async () => {
    store.set(ORDER_KEY, ['gone', 'm2']);
    const { order, ids } = await made();
    expect(ids()).toEqual(['m2', 'local', 'm1', 'm3']);
    order.place('m1', 'm2');
    await flushAsync();
    expect(store.get(ORDER_KEY)).toEqual(['gone', 'm1', 'm2', 'local', 'm3']);
  });

  it('writes nothing for a move that moves nothing', async () => {
    const { order } = await made();
    order.place('local', 'm1');
    order.place('m3', null);
    order.place('m1', 'm1');
    await flushAsync();
    expect(writes()).toBe(0);
    expect(order.sort(USUAL)).toBe(USUAL);
  });

  it('ignores what is no list of ids', async () => {
    for (const value of ['m2', { m2: 1 }, 7]) {
      store.set(ORDER_KEY, value);
      expect((await made()).ids()).toEqual(['local', 'm1', 'm2', 'm3']);
    }
    store.set(ORDER_KEY, ['m2', 5, null, 'm2', 'local']);
    expect((await made()).ids()).toEqual(['m2', 'local', 'm1', 'm3']);
  });
});

describe('a read that fails or comes late', () => {
  it('makes a change from before the read on top of what is stored', async () => {
    store.set(ORDER_KEY, ['m3', 'm2', 'm1', 'local']);
    const order = new MachineOrder(() => USUAL.map((m) => m.id));
    order.init(client);
    order.place('local', 'm2');
    expect(order.sort(USUAL).map((m) => m.id)).toEqual(['m1', 'local', 'm2', 'm3']);
    await flushAsync();
    expect(order.sort(USUAL).map((m) => m.id)).toEqual(['m3', 'local', 'm2', 'm1']);
    expect(store.get(ORDER_KEY)).toEqual(['m3', 'local', 'm2', 'm1']);
  });

  it('writes nothing after a failed read, and reads again on the next connection', async () => {
    store.set(ORDER_KEY, ['m3', 'local']);
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = () => {
      throw new RpcFail('INTERNAL', 'nope');
    };
    const { order, ids } = await made();
    expect(ids()).toEqual(['local', 'm1', 'm2', 'm3']);
    order.place('m2', 'm1');
    await flushAsync();
    expect(ids()).toEqual(['local', 'm2', 'm1', 'm3']);
    expect(writes()).toBe(0);
    server.handlers['uiState.get'] = get;
    server.drop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.status).toBe('open');
    // What was stored, with the change made meanwhile on top.
    expect(ids()).toEqual(['m3', 'local', 'm2', 'm1']);
  });
});

describe('a drag', () => {
  it('shows at once, and is stored when it is let go', async () => {
    const { order, ids } = await made();
    order.try('m3', 'local');
    expect(ids()).toEqual(['m3', 'local', 'm1', 'm2']);
    order.try('m3', 'm2');
    expect(ids()).toEqual(['local', 'm1', 'm3', 'm2']);
    await flushAsync();
    expect(writes()).toBe(0);
    order.keep();
    expect(ids()).toEqual(['local', 'm1', 'm3', 'm2']);
    await flushAsync();
    expect(store.get(ORDER_KEY)).toEqual(['local', 'm1', 'm3', 'm2']);
  });

  it('is forgotten when it is called off', async () => {
    const { order } = await made();
    order.try('m3', 'local');
    order.putBack();
    expect(order.sort(USUAL)).toBe(USUAL);
    order.keep();
    await flushAsync();
    expect(writes()).toBe(0);
  });
});
