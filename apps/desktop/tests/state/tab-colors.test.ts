import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { TAB_COLORS_KEY, TAB_COLORS_MAX } from '../../src/lib/state/tab-colors.svelte';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { FakeServer, RpcFail } from '../service/fake-ws';

/** A chat tab's colour (tab colours spec). */

let server: FakeServer;
let client: ServiceClient;
const store = new Map<string, unknown>();
const flushAsync = () => vi.advanceTimersByTimeAsync(0);
const stored = () => store.get(TAB_COLORS_KEY);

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

const made = async (localMachineId = 'pc'): Promise<TabsState> => {
  const t = new TabsState();
  t.init(client, { localMachineId: () => localMachineId });
  const p = t.restore();
  await flushAsync();
  await p;
  return t;
};

describe('tab colours', () => {
  it('keeps a colour over a restart and over closing the tab, and clears it', async () => {
    const t = await made();
    t.openTab('s1');
    expect(t.colors.of('pc/s1')).toBeNull();
    t.colors.set('pc/s1', 'teal');
    expect(t.colors.of('pc/s1')).toBe('teal');
    t.close('s1');
    await flushAsync();
    const again = await made();
    again.openTab('s1');
    expect(again.colors.of('pc/s1')).toBe('teal');
    again.colors.set('pc/s1', null);
    expect(again.colors.of('pc/s1')).toBeNull();
    await flushAsync();
    expect(stored()).toEqual({});
  });

  it('follows a chat to another machine, its tab open or not', async () => {
    const t = await made();
    t.openTab('s1');
    t.colors.set('pc/s1', 'rose');
    t.colors.set('pc/s2', 'blue');
    for (const sessionId of ['s1', 's2', 's3'])
      t.retarget({ machineId: 'pc', sessionId }, { machineId: 'wobble', sessionId });
    await flushAsync();
    expect(stored()).toEqual({ 'wobble/s1': 'rose', 'wobble/s2': 'blue' });
  });

  it("reads This PC's keys from before its id was known, and drops what it can't read", async () => {
    store.set(TAB_COLORS_KEY, {
      'local/s1': 'green',
      'pc/s2': 'plaid',
      'pc/s3': 7,
      'pc/s4': 'slate',
    });
    const t = await made();
    expect(['s1', 's2', 's3', 's4'].map((s) => t.colors.of(`pc/${s}`))).toEqual([
      'green',
      null,
      null,
      'slate',
    ]);
    for (const broken of ['teal', ['teal'], 3]) {
      store.set(TAB_COLORS_KEY, broken);
      expect((await made()).colors.of('pc/s1')).toBeNull();
    }
    // No colour by the name of something every object has.
    store.set(TAB_COLORS_KEY, { 'pc/s1': 'constructor' });
    expect((await made()).colors.of('pc/s1')).toBeNull();
  });

  it('keeps the chats coloured last, up to the limit', async () => {
    store.set(
      TAB_COLORS_KEY,
      Object.fromEntries(Array.from({ length: TAB_COLORS_MAX }, (_, i) => [`pc/c${i}`, 'blue'])),
    );
    const t = await made();
    // Coloured again, the oldest is the newest.
    t.colors.set('pc/c0', 'amber');
    t.colors.set('pc/new', 'cyan');
    await flushAsync();
    expect(Object.keys(stored() as object)).toHaveLength(TAB_COLORS_MAX);
    expect(t.colors.of('pc/c0')).toBe('amber');
    expect(t.colors.of('pc/c1')).toBeNull();
    expect(t.colors.of('pc/new')).toBe('cyan');
  });

  it("a failed read never costs the stored colours: they're read again before a write", async () => {
    store.set(TAB_COLORS_KEY, { 'pc/s1': 'violet', 'pc/s2': 'blue' });
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = () => {
      throw new RpcFail('BUSY');
    };
    const t = await made();
    expect(t.colors.of('pc/s1')).toBeNull();
    // Still unreadable: the new colour shows, nothing is written.
    t.colors.set('pc/s2', 'rose');
    await flushAsync();
    expect(t.colors.of('pc/s2')).toBe('rose');
    expect(stored()).toEqual({ 'pc/s1': 'violet', 'pc/s2': 'blue' });
    server.handlers['uiState.get'] = get;
    t.colors.set('pc/s3', 'teal');
    await flushAsync();
    expect(stored()).toEqual({ 'pc/s1': 'violet', 'pc/s2': 'rose', 'pc/s3': 'teal' });
    expect(t.colors.of('pc/s1')).toBe('violet');
  });
});
