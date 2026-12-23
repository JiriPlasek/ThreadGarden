import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BAR_AT_FIRST, type BarSetup } from '../../src/lib/bar/items';
import { ServiceClient } from '../../src/lib/service/client';
import { BOTTOM_BAR_KEY, BottomBarState } from '../../src/lib/state/bottom-bar.svelte';
import { FakeServer, RpcFail } from '../service/fake-ws';

/** The bottom bar's arrangement on the local service: never lost, never shown twice. */

let server: FakeServer;
let client: ServiceClient;
const store = new Map<string, unknown>();
const flushAsync = () => vi.advanceTimersByTimeAsync(0);
const stored = () => store.get(BOTTOM_BAR_KEY) as BarSetup | undefined;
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

const made = async (): Promise<BottomBarState> => {
  const bar = new BottomBarState();
  bar.init(client);
  const p = bar.restore();
  await flushAsync();
  await p;
  return bar;
};

describe('what is kept', () => {
  it('is not ready until the stored arrangement was read', async () => {
    store.set(BOTTOM_BAR_KEY, { ...BAR_AT_FIRST, look: 'bars' });
    const bar = new BottomBarState();
    bar.init(client);
    expect(bar.ready).toBe(false);
    const p = bar.restore();
    expect(bar.ready).toBe(false);
    await flushAsync();
    await p;
    expect(bar.ready).toBe(true);
    expect(bar.setup.look).toBe('bars');
  });

  it('keeps each change over a restart', async () => {
    const bar = await made();
    bar.place('git', 'left', 'machines');
    bar.hide('limits');
    bar.setLook('bars');
    bar.setFigure('disk', false);
    await flushAsync();
    const again = await made();
    expect(again.setup.left).toEqual(['git', 'machines']);
    expect(again.setup.hidden).toContain('limits');
    expect(again.setup.look).toBe('bars');
    expect(again.setup.figures).toEqual(['ram', 'cpu']);
    again.show('limits');
    again.reset();
    expect(again.setup).toEqual(BAR_AT_FIRST);
    await flushAsync();
    expect(stored()).toEqual(BAR_AT_FIRST);
  });

  it('writes nothing for a change that changes nothing', async () => {
    const bar = await made();
    bar.show('machines');
    bar.setLook('figures');
    bar.setFigure('ram', true);
    bar.reset();
    await flushAsync();
    expect(writes()).toBe(0);
  });
});

describe('a read that fails or comes late', () => {
  it('shows the arrangement at first, and reads again on the next connection', async () => {
    store.set(BOTTOM_BAR_KEY, { ...BAR_AT_FIRST, look: 'bars' });
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = () => {
      throw new RpcFail('INTERNAL', 'nope');
    };
    const bar = await made();
    expect(bar.ready).toBe(true);
    expect(bar.setup).toEqual(BAR_AT_FIRST);
    server.handlers['uiState.get'] = get;
    server.drop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.status).toBe('open');
    expect(bar.setup.look).toBe('bars');
    expect(writes()).toBe(0);
  });

  it('makes a change from before the read on top of what is stored', async () => {
    store.set(BOTTOM_BAR_KEY, { ...BAR_AT_FIRST, left: ['git', 'machines'], look: 'bars' });
    const bar = new BottomBarState();
    bar.init(client);
    bar.hide('limits');
    expect(bar.setup.hidden).toContain('limits');
    await flushAsync();
    expect(bar.setup.left).toEqual(['git', 'machines']);
    expect(bar.setup.look).toBe('bars');
    expect(bar.setup.hidden).toContain('limits');
    expect(stored()?.left).toEqual(['git', 'machines']);
    expect(stored()?.hidden).toContain('limits');
  });

  it('reads before it writes after a failed read, so nothing stored is lost', async () => {
    store.set(BOTTOM_BAR_KEY, { ...BAR_AT_FIRST, left: ['git', 'machines'] });
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = () => {
      throw new RpcFail('INTERNAL', 'nope');
    };
    const bar = await made();
    bar.hide('limits');
    await flushAsync();
    expect(writes()).toBe(0);
    server.handlers['uiState.get'] = get;
    bar.setLook('bars');
    await flushAsync();
    expect(stored()?.left).toEqual(['git', 'machines']);
    expect(stored()?.hidden).toContain('limits');
    expect(stored()?.look).toBe('bars');
  });

  it('saves a change made meanwhile as soon as the stored arrangement can be read', async () => {
    store.set(BOTTOM_BAR_KEY, { ...BAR_AT_FIRST, left: ['git', 'machines'] });
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = () => {
      throw new RpcFail('INTERNAL', 'nope');
    };
    const bar = await made();
    bar.hide('limits');
    await flushAsync();
    server.handlers['uiState.get'] = get;
    server.drop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.status).toBe('open');
    expect(stored()?.left).toEqual(['git', 'machines']);
    expect(stored()?.hidden).toContain('limits');
  });
});

describe('a drag', () => {
  it('shows at once and is stored once, when let go', async () => {
    const bar = await made();
    bar.try('limits', 'left', 'machines');
    expect(bar.shown.left).toEqual(['limits', 'machines']);
    expect(bar.setup.left).toEqual(['machines']);
    bar.try('limits', 'left', null);
    expect(bar.shown.left).toEqual(['machines', 'limits']);
    await flushAsync();
    expect(writes()).toBe(0);
    bar.keep();
    expect(bar.setup.left).toEqual(['machines', 'limits']);
    expect(bar.shown).toBe(bar.setup);
    await flushAsync();
    expect(writes()).toBe(1);
    expect(stored()?.left).toEqual(['machines', 'limits']);
  });

  it('called off leaves everything as it was', async () => {
    const bar = await made();
    bar.try('limits', 'left', null);
    bar.putBack();
    expect(bar.shown).toEqual(BAR_AT_FIRST);
    bar.keep();
    await flushAsync();
    expect(bar.setup).toEqual(BAR_AT_FIRST);
    expect(writes()).toBe(0);
  });
});

describe('RAM on the bar', () => {
  it('is there while the machines are, with that figure', async () => {
    const bar = await made();
    expect(bar.showsRam).toBe(true);
    bar.setFigure('ram', false);
    expect(bar.showsRam).toBe(false);
    bar.setFigure('ram', true);
    bar.hide('machines');
    expect(bar.showsRam).toBe(false);
  });
});
