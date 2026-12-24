import type { MachineInfo, PairedMachine } from '@threadgarden/protocol';
import {
  MACHINE_HISTORY_CAPABILITY,
  PROTOCOL_VERSION,
  UPDATE_CAPABILITY,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { LINK_DROP_GRACE_MS, MachinesState } from '../../src/lib/state/machines.svelte';
import { FakeServer, RpcFail, routedImpl } from '../service/fake-ws';

const LOCAL_PORT = 5555;
const LOCAL_ID = 'local-machine';
const M1 = 'machine-1';
const M2 = 'machine-2';

const info = (id: string, name: string): MachineInfo => ({
  id,
  name,
  platform: 'linux',
  headless: true,
  home: '/home/u',
  capabilities: ['remote'],
});
const paired = (id: string, name: string): PairedMachine => ({
  id,
  name,
  address: '192.168.1.5',
  port: 47380,
  fingerprint: 'aa',
  addedAt: 1,
  unlocked: false,
});

let local: FakeServer;
let remotes: Map<string, FakeServer>;
let pairedList: PairedMachine[];
let localClient: ServiceClient;
let machines: MachinesState;
let tokens: {
  get: Mock<(id: string) => Promise<string | null>>;
  set: Mock<(id: string, token: string) => Promise<void>>;
  clear: Mock<(id: string) => Promise<void>>;
};
let impl: typeof WebSocket;
let uiStore: Map<string, unknown>;

const remote = (id: string): FakeServer => {
  let s = remotes.get(id);
  if (!s) {
    s = new FakeServer();
    s.handlers.hello = () => ({
      serviceVersion: '1.4.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: info(id, id),
    });
    remotes.set(id, s);
  }
  return s;
};

const setup = async (list: PairedMachine[], stored: Record<string, string> = {}) => {
  pairedList = list;
  const store = new Map(Object.entries(stored));
  tokens = {
    get: vi.fn(async (id: string): Promise<string | null> => store.get(id) ?? null),
    set: vi.fn(async (id: string, t: string) => void store.set(id, t)),
    clear: vi.fn(async (id: string) => void store.delete(id)),
  };
  localClient = new ServiceClient({ WebSocketImpl: impl });
  machines = new MachinesState();
  machines.init(localClient, localClient, {
    relayUrl: (id) => `ws://127.0.0.1:${LOCAL_PORT}/relay?machine=${id}`,
    localToken: () => 'local-token',
    tokens,
    makeClient: (o) => new ServiceClient({ ...o, WebSocketImpl: impl }),
  });
  const p = localClient.connect(`ws://127.0.0.1:${LOCAL_PORT}`, 'local-token');
  await vi.advanceTimersByTimeAsync(0);
  await p;
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  local = new FakeServer();
  remotes = new Map();
  local.handlers.hello = () => ({
    serviceVersion: '1.4.0',
    protocolVersion: PROTOCOL_VERSION,
    machine: info(LOCAL_ID, 'my-host'),
  });
  local.handlers['machines.list'] = () => pairedList;
  local.handlers['machines.unlock'] = () => ({});
  local.handlers['machines.remove'] = () => ({ revoked: true });
  uiStore = new Map();
  local.handlers['uiState.get'] = (p) => ({
    value: uiStore.get((p as { key: string }).key) ?? null,
  });
  local.handlers['uiState.set'] = (p) => {
    const { key, value } = p as { key: string; value: unknown };
    uiStore.set(key, value);
    return {};
  };
  impl = routedImpl((url) =>
    url.includes('/relay?machine=') ? remote(url.split('=')[1]!) : local,
  );
});
afterEach(() => {
  localClient.close();
  for (const m of machines.list) m.client.close();
  vi.useRealTimers();
});

describe('MachinesState', () => {
  it('remembers icons by machine ID on this device, even while icons are disabled', async () => {
    await setup([paired(M1, 'Ubuntu PC')]);
    machines.setIcon(LOCAL_ID, 'star');
    machines.setIcon(M1, 'rocket');
    machines.setIconsDisabled(true);
    await vi.advanceTimersByTimeAsync(0);
    localClient.close();

    await setup([paired(M1, 'Renamed')]);
    const restoring = machines.restoreIcons();
    await vi.advanceTimersByTimeAsync(0);
    await restoring;
    expect(machines.iconsDisabled).toBe(true);
    machines.setIconsDisabled(false);
    expect(machines.iconFor(LOCAL_ID)).toBe('star');
    expect(machines.iconFor(M1)).toBe('rocket');

    local.push('machines.changed', []);
    await vi.advanceTimersByTimeAsync(0);
    expect(uiStore.get('machines.icons')).toEqual({
      disabled: false,
      icons: { [LOCAL_ID]: 'star' },
    });
  });

  it('ignores unknown saved icons and avoids reusing a chosen icon for a default', async () => {
    uiStore.set('machines.icons', {
      disabled: 'yes',
      icons: { [LOCAL_ID]: 'server', [M1]: 'unknown' },
    });
    await setup([paired(M1, 'Ubuntu PC'), paired(M2, 'Fedora PC')]);
    const restoring = machines.restoreIcons();
    await vi.advanceTimersByTimeAsync(0);
    await restoring;
    expect(machines.iconsDisabled).toBe(false);
    expect(machines.iconFor(LOCAL_ID)).toBe('server');
    expect(machines.iconFor(M1)).toBe('monitor');
    expect(machines.iconFor(M2)).toBe('laptop');
  });

  const restoreIcons = async () => {
    const restoring = machines.restoreIcons();
    await vi.advanceTimersByTimeAsync(0);
    await restoring;
  };

  it("keeps a machine's default icon when another machine is removed", async () => {
    await setup([paired(M1, 'Ubuntu PC'), paired(M2, 'Fedora PC')]);
    await restoreIcons();
    expect(machines.iconFor(LOCAL_ID)).toBe('monitor');
    expect(machines.iconFor(M1)).toBe('server');
    expect(machines.iconFor(M2)).toBe('laptop');

    local.push('machines.changed', [paired(M2, 'Fedora PC')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.iconFor(LOCAL_ID)).toBe('monitor');
    expect(machines.iconFor(M2)).toBe('laptop');
    // Kept, so a restart shows the same icons.
    expect(uiStore.get('machines.icons')).toEqual({
      disabled: false,
      icons: { [LOCAL_ID]: 'monitor', [M2]: 'laptop' },
    });
  });

  it('gives a newly paired machine an unused icon without moving the others', async () => {
    await setup([paired(M1, 'Ubuntu PC')]);
    await restoreIcons();
    machines.setIcon(LOCAL_ID, 'laptop');
    pairedList = [paired(M1, 'Ubuntu PC'), paired(M2, 'Fedora PC')];
    local.push('machines.changed', pairedList);
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.iconFor(M1)).toBe('server');
    expect(machines.iconFor(M2)).toBe('monitor');
  });

  it("choosing one machine's icon leaves the others' icons alone", async () => {
    await setup([paired(M1, 'Ubuntu PC')]);
    await restoreIcons();
    machines.setIcon(LOCAL_ID, 'server');
    expect(machines.iconFor(LOCAL_ID)).toBe('server');
    expect(machines.iconFor(M1)).toBe('server');
  });

  it('keeps an icon chosen while the stored icons load', async () => {
    uiStore.set('machines.icons', { disabled: false, icons: { [LOCAL_ID]: 'star', [M1]: 'cpu' } });
    await setup([paired(M1, 'Ubuntu PC')]);
    const restoring = machines.restoreIcons();
    machines.setIcon(M1, 'rocket');
    await vi.advanceTimersByTimeAsync(0);
    await restoring;
    expect(machines.iconFor(LOCAL_ID)).toBe('star');
    expect(machines.iconFor(M1)).toBe('rocket');
    await vi.advanceTimersByTimeAsync(0);
    expect(uiStore.get('machines.icons')).toEqual({
      disabled: false,
      icons: { [LOCAL_ID]: 'star', [M1]: 'rocket' },
    });
  });

  it('unlocks and connects every paired machine through the relay', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('on');
    expect(local.calls('machines.unlock').map((c) => c.params)).toEqual([
      { machineId: M1, token: 'tok' },
    ]);
    expect(remote(M1).url).toBe(`ws://127.0.0.1:${LOCAL_PORT}/relay?machine=${M1}`);
    expect(remote(M1).protocols[0]).toEqual(['threadgarden.local-token', 'pahub.local-token']);
    expect(machines.get(M1)?.info?.id).toBe(M1);
  });

  it('lists This PC first, named from the local hello, mirroring the local client', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.list.map((m) => m.id)).toEqual([LOCAL_ID, M1]);
    expect(machines.local).toMatchObject({ id: LOCAL_ID, local: true, status: 'on' });
    local.drop();
    expect(machines.local?.status).toBe('unreachable');
  });

  it('marks a machine without a keychain token locked and does not connect it', async () => {
    await setup([paired(M1, 'Ubuntu PC')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('locked');
    expect(local.calls('machines.unlock')).toEqual([]);
    expect(remote(M1).sockets).toHaveLength(0);
  });

  it('reconnects after the remote drops and replays reconnect handlers', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const reconnects = vi.fn();
    machines.get(M1)!.client.onReconnect(reconnects);
    remote(M1).drop(4502);
    // Back within the grace: it never stopped being on.
    expect(machines.get(M1)?.status).toBe('on');
    await vi.advanceTimersByTimeAsync(300);
    expect(machines.get(M1)?.status).toBe('on');
    expect(reconnects).toHaveBeenCalledOnce();
  });

  it('a machine whose link stays down past the grace is unreachable, and on again once back', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    remote(M1).refuse = true;
    remote(M1).drop(4502);
    await vi.advanceTimersByTimeAsync(LINK_DROP_GRACE_MS - 1);
    expect(machines.get(M1)?.status).toBe('on');
    await vi.advanceTimersByTimeAsync(1);
    expect(machines.get(M1)?.status).toBe('unreachable');
    remote(M1).refuse = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('unlocks again after the local service restarts', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.unlock')).toHaveLength(1);
    local.drop(1006);
    remote(M1).drop(1001);
    await vi.advanceTimersByTimeAsync(1000);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('stops on a certificate mismatch and says so', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    remote(M1).drop(4409);
    expect(machines.get(M1)?.status).toBe('mismatch');
    const attempts = remote(M1).sockets.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(remote(M1).sockets).toHaveLength(attempts);
    expect(machines.get(M1)?.status).toBe('mismatch');
  });

  it('treats a hello from another machine id as a mismatch and stops (spec §6)', async () => {
    // Defence in depth: the relay pins the certificate; the id must match the pairing too.
    remote(M1).handlers.hello = () => ({
      serviceVersion: '1.4.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: info('someone-else', 'Other PC'),
    });
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const entry = machines.get(M1)!;
    expect(entry.status).toBe('mismatch');
    expect(entry.info).toBeNull();
    expect(entry.client.status).toBe('closed');
    // Never seen as open, so nothing used it: no request beyond hello went out.
    expect(remote(M1).calls('machine.get')).toEqual([]);
    const attempts = remote(M1).sockets.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(remote(M1).sockets).toHaveLength(attempts);
    expect(machines.get(M1)?.status).toBe('mismatch');
  });

  it('accepts a hello without a machine (an older service) and the right id', async () => {
    remote(M1).handlers.hello = () => ({ serviceVersion: 'x', protocolVersion: 16 });
    await setup([paired(M1, 'A'), paired(M2, 'B')], { [M1]: 't1', [M2]: 't2' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('on');
    expect(machines.get(M2)?.status).toBe('on');
  });

  it('stops when the machine refuses the device', async () => {
    await setup([paired(M1, 'A')], { [M1]: 't1' });
    await vi.advanceTimersByTimeAsync(0);
    remote(M1).drop(4403);
    expect(machines.get(M1)?.status).toBe('refused');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(remote(M1).sockets).toHaveLength(1);
  });

  /** The local service as after a restart: it no longer holds M1's token until it is unlocked again. */
  const forgetToken = (id: string): void => {
    remote(id).refuseWith = 4404;
    local.handlers['machines.unlock'] = (p) => {
      remote((p as { machineId: string }).machineId).refuseWith = null;
      return {};
    };
  };

  it.each([4404, 4401])(
    'a relay closed %i hands the token over again and reconnects, never Pair again',
    async (code) => {
      await setup([paired(M1, 'A')], { [M1]: 'tok' });
      await vi.advanceTimersByTimeAsync(0);
      expect(local.calls('machines.unlock')).toHaveLength(1);
      forgetToken(M1);
      const seen: string[] = [];
      remote(M1).drop(code);
      seen.push(machines.get(M1)!.status);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).not.toContain('locked');
      expect(local.calls('machines.unlock')).toHaveLength(2);
      expect(local.calls('machines.unlock')[1]?.params).toEqual({ machineId: M1, token: 'tok' });
      expect(machines.get(M1)?.status).toBe('on');
    },
  );

  it('the token handed over again after a lost one heals a relay retrying on its own', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    forgetToken(M1);
    // The link dropped; the client's own retry meets a relay without the token.
    remote(M1).drop(1006);
    await vi.advanceTimersByTimeAsync(300);
    expect(machines.get(M1)?.status).not.toBe('locked');
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('a relay still closed 4404 after the token was handed over again says Pair again and stops', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    // The service takes the token but still has no such machine for the relay.
    remote(M1).refuseWith = 4404;
    remote(M1).drop(4404);
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(machines.get(M1)?.status).toBe('locked');
    const sockets = remote(M1).sockets.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(remote(M1).sockets).toHaveLength(sockets);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(machines.get(M1)?.status).toBe('locked');
  });

  it('a 4404 after the link was on again gets one more hand-over', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    for (const n of [2, 3]) {
      forgetToken(M1);
      remote(M1).drop(4404);
      await vi.advanceTimersByTimeAsync(0);
      expect(local.calls('machines.unlock')).toHaveLength(n);
      expect(machines.get(M1)?.status).toBe('on');
    }
  });

  it('a 4404 when the keychain no longer has the token says Pair again', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    await tokens.clear(M1);
    remote(M1).drop(4404);
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('locked');
    expect(local.calls('machines.unlock')).toHaveLength(1);
  });

  it('a failed unlock shows Connecting… and is tried again with backoff, not Pair again', async () => {
    let failures = 3;
    local.handlers['machines.unlock'] = () => {
      if (failures-- > 0) throw new RpcFail('INTERNAL', 'busy');
      return {};
    };
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('connecting');
    expect(local.calls('machines.unlock')).toHaveLength(1);
    // Never a tight loop: the waits double from a second.
    await vi.advanceTimersByTimeAsync(900);
    expect(local.calls('machines.unlock')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(machines.get(M1)?.status).toBe('connecting');
    // Then 2 s (at 3 s), then 4 s (at 7 s).
    await vi.advanceTimersByTimeAsync(1_700);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(local.calls('machines.unlock')).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(local.calls('machines.unlock')).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(400);
    expect(local.calls('machines.unlock')).toHaveLength(4);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('a failed unlock is not tried again once the machine is removed', async () => {
    local.handlers['machines.unlock'] = () => {
      throw new RpcFail('INTERNAL', 'busy');
    };
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('connecting');
    pairedList = [];
    local.push('machines.changed', pairedList);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(machines.get(M1)).toBeUndefined();
    expect(local.calls('machines.unlock')).toHaveLength(1);
  });

  it('an unlock cut off by the local service going down waits for its next open', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    local.silent.add('machines.unlock');
    machines.reconnect(M1);
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    const reads = tokens.get.mock.calls.length;
    // Down for longer than the first backoff: no timer reads the keychain meanwhile.
    local.refuse = true;
    local.drop(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tokens.get.mock.calls.length).toBe(reads);
    expect(machines.get(M1)?.status).not.toBe('locked');
    local.silent.delete('machines.unlock');
    local.refuse = false;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(local.calls('machines.unlock')).toHaveLength(3);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it.each(['INVALID_PARAMS', 'NOT_FOUND'])(
    'an unlock refused with %s, which no retry passes, says Pair again',
    async (code) => {
      local.handlers['machines.unlock'] = () => {
        throw new RpcFail(code, code);
      };
      await setup([paired(M1, 'A')], { [M1]: 'tok' });
      await vi.advanceTimersByTimeAsync(0);
      expect(machines.get(M1)?.status).toBe('locked');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(local.calls('machines.unlock')).toHaveLength(1);
      expect(remote(M1).sockets).toHaveLength(0);
    },
  );

  it('a keychain that fails is read a few more times, then says Pair again', async () => {
    await setup([], { [M1]: 'tok' });
    tokens.get.mockRejectedValue(new Error('secret service unavailable'));
    pairedList = [paired(M1, 'A')];
    local.push('machines.changed', pairedList);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokens.get).toHaveBeenCalledTimes(1);
    expect(machines.get(M1)?.status).toBe('connecting');
    // Read again after 1 s and 2 s; the third failure is the last.
    await vi.advanceTimersByTimeAsync(1_100);
    expect(tokens.get).toHaveBeenCalledTimes(2);
    expect(machines.get(M1)?.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(tokens.get).toHaveBeenCalledTimes(3);
    expect(machines.get(M1)?.status).toBe('locked');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(tokens.get).toHaveBeenCalledTimes(3);
    expect(local.calls('machines.unlock')).toHaveLength(0);
  });

  it('a hand-over that times out while the relay is open leaves the working link alone', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(remote(M1).sockets).toHaveLength(1);
    local.silent.add('machines.unlock');
    machines.reconnect(M1);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(machines.get(M1)?.status).toBe('on');
    local.silent.delete('machines.unlock');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(remote(M1).sockets).toHaveLength(1);
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('each local service start gives a machine whose relay never opened a fresh hand-over', async () => {
    await setup([paired(M1, 'A')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    // The service lost the token, and the machine is off: unlocked, it is unreachable.
    remote(M1).refuseWith = 4404;
    local.handlers['machines.unlock'] = () => {
      remote(M1).refuseWith = 4502;
      return {};
    };
    remote(M1).drop(4404);
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.unlock')).toHaveLength(2);
    expect(machines.get(M1)?.status).not.toBe('locked');
    // The local service restarts.
    local.drop(1006);
    await vi.advanceTimersByTimeAsync(300);
    expect(local.calls('machines.unlock')).toHaveLength(3);
    // ...and again: the relay's retry meets it before the token does.
    local.refuse = true;
    local.drop(1006);
    remote(M1).refuseWith = 4404;
    const sockets = remote(M1).sockets.length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(remote(M1).sockets.length).toBeGreaterThan(sockets);
    expect(machines.get(M1)?.status).not.toBe('locked');
    local.refuse = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(machines.get(M1)?.status).not.toBe('locked');
    expect(local.calls('machines.unlock').length).toBeGreaterThan(3);
  });

  it('a named paired machine says a method it lacks is not supported there', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const ask = (c: ServiceClient) =>
      c.request('chat.timeline', { sessionId: 's' } as never).catch((e: unknown) => e);
    const p = ask(machines.get(M1)!.client);
    await vi.advanceTimersByTimeAsync(0);
    expect(await p).toMatchObject({
      code: 'METHOD_NOT_FOUND',
      message: 'Not supported on Ubuntu PC. Update Threadgarden there.',
    });
    // Renamed: the new name.
    pairedList = [{ ...paired(M1, 'wobble') }];
    local.push('machines.changed', pairedList);
    await vi.advanceTimersByTimeAsync(0);
    const q = ask(machines.get(M1)!.client);
    await vi.advanceTimersByTimeAsync(0);
    expect(await q).toMatchObject({
      message: 'Not supported on wobble. Update Threadgarden there.',
    });
  });

  it('accepts a remote on protocol 16 or 18 but not 15 or 19', async () => {
    const proto = (id: string, v: number) => {
      remote(id).handlers.hello = () => ({ serviceVersion: 'x', protocolVersion: v });
    };
    proto('m16', 16);
    proto('m18', 18);
    proto('m15', 15);
    proto('m19', 19);
    await setup([paired('m16', 'a'), paired('m18', 'b'), paired('m15', 'c'), paired('m19', 'd')], {
      m16: 't',
      m18: 't',
      m15: 't',
      m19: 't',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get('m16')?.status).toBe('on');
    expect(machines.get('m18')?.status).toBe('on');
    expect(machines.get('m15')?.status).toBe('incompatible');
    expect(machines.get('m19')?.status).toBe('incompatible');
  });

  it('an incompatible hello still records version and updatability', async () => {
    remote(M1).handlers.hello = () => ({
      serviceVersion: '0.9.0',
      protocolVersion: 19,
      machine: { ...info(M1, M1), capabilities: ['remote', UPDATE_CAPABILITY] },
    });
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const entry = machines.get(M1)!;
    expect(entry.status).toBe('incompatible');
    expect(entry.version).toBe('0.9.0');
    expect(entry.canUpdate).toBe(true);
  });

  it('a machine on a normal open records version; one without the capability cannot update', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)).toMatchObject({ version: '1.4.0', canUpdate: false });
  });

  it("a machine's version survives a desktop restart via machines.versions", async () => {
    remote(M1).handlers.hello = () => ({
      serviceVersion: '0.9.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: { ...info(M1, M1), capabilities: ['remote', UPDATE_CAPABILITY] },
    });
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(uiStore.get('machines.versions')).toEqual({
      [M1]: { version: '0.9.0', canUpdate: true, keepsRecord: false },
    });
    localClient.close();
    machines.get(M1)!.client.close();
    // The machine is off now; a fresh desktop still shows what it last saw.
    remote(M1).refuse = true;
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)).toMatchObject({ version: '0.9.0', canUpdate: true });
  });

  it('remembers that a machine keeps a record of its last day, as its version', async () => {
    const hello = (...capabilities: string[]) => ({
      serviceVersion: '0.9.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: { ...info(M1, M1), capabilities: ['remote', ...capabilities] },
    });
    /** What the app knows of it right after a start. */
    const afterStart = async () => {
      await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
      await vi.advanceTimersByTimeAsync(0);
      const { status, info, keepsRecord } = machines.get(M1)!;
      localClient.close();
      machines.get(M1)!.client.close();
      return { on: status === 'on', known: info !== null, keepsRecord };
    };
    // Off, and stored by an app that didn't know of records.
    uiStore.set('machines.versions', { [M1]: { version: '0.9.0', canUpdate: false } });
    remote(M1).refuse = true;
    expect(await afterStart()).toEqual({ on: false, known: false, keepsRecord: false });
    remote(M1).refuse = false;
    remote(M1).handlers.hello = () => hello();
    expect(await afterStart()).toEqual({ on: true, known: true, keepsRecord: false });
    remote(M1).handlers.hello = () => hello(MACHINE_HISTORY_CAPABILITY);
    expect(await afterStart()).toEqual({ on: true, known: true, keepsRecord: true });
    // Off again when the app is started.
    remote(M1).refuse = true;
    expect(await afterStart()).toEqual({ on: false, known: false, keepsRecord: true });
  });

  it('forgets the version of a removed machine', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(uiStore.get('machines.versions')).toHaveProperty(M1);
    await machines.remove(M1);
    expect(uiStore.get('machines.versions')).toEqual({});
  });

  it('openForUpdate connects despite an out-of-range protocol, apart from the entry', async () => {
    remote(M1).handlers.hello = () => ({
      serviceVersion: '0.9.0',
      protocolVersion: 19,
      machine: info(M1, M1),
    });
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const entry = machines.get(M1)!;
    expect(entry.status).toBe('incompatible');
    const p = machines.openForUpdate(M1);
    await vi.advanceTimersByTimeAsync(0);
    const c = await p;
    expect(c.status).toBe('open');
    expect(c).not.toBe(entry.client);
    expect(entry.status).toBe('incompatible');
    expect(remote(M1).url).toBe(`ws://127.0.0.1:${LOCAL_PORT}/relay?machine=${M1}`);
    c.close();
  });

  it('openForUpdate rejects when the connection fails', async () => {
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    remote(M1).refuse = true;
    const p = machines.openForUpdate(M1);
    const assertion = expect(p).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(machines.get(M1)?.status).toBe('on');
  });

  it('reconnect tries a client that gave up on an incompatible machine again', async () => {
    const hello = (protocolVersion: number, serviceVersion: string) => () => ({
      serviceVersion,
      protocolVersion,
      machine: { ...info(M1, M1), capabilities: ['remote', UPDATE_CAPABILITY] },
    });
    remote(M1).handlers.hello = hello(19, '0.9.0');
    await setup([paired(M1, 'Ubuntu PC')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.status).toBe('incompatible');

    remote(M1).handlers.hello = hello(PROTOCOL_VERSION, '1.0.0');
    machines.reconnect(M1);
    await vi.advanceTimersByTimeAsync(0);

    expect(machines.get(M1)).toMatchObject({ status: 'on', version: '1.0.0' });
  });

  it('pairs: keychain first, then connect', async () => {
    await setup([]);
    const order: string[] = [];
    tokens.set.mockImplementation(async () => void order.push('keychain'));
    const p = paired(M1, 'Ubuntu PC');
    local.handlers['machines.pair'] = () => ({ machine: p, token: 'tok' });
    remote(M1).handlers.hello = () => {
      order.push('connect');
      return { serviceVersion: 'x', protocolVersion: PROTOCOL_VERSION };
    };
    const added = vi.fn();
    machines.onAdded(added);
    const pending = machines.pair({ address: '192.168.1.5', code: 'C', deviceName: 'Laptop' });
    await vi.advanceTimersByTimeAsync(0);
    const entry = await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['keychain', 'connect']);
    expect(tokens.set).toHaveBeenCalledWith(M1, 'tok');
    expect(entry.id).toBe(M1);
    expect(machines.get(M1)?.status).toBe('on');
    expect(added).toHaveBeenCalledOnce();
  });

  it('pair: a keychain failure revokes the pairing and rethrows', async () => {
    await setup([]);
    tokens.set.mockRejectedValue(new Error('keychain locked'));
    local.handlers['machines.pair'] = () => ({ machine: paired(M1, 'U'), token: 'tok' });
    const pending = machines.pair({ address: 'a', code: 'C', deviceName: 'L' });
    const assertion = expect(pending).rejects.toThrow('keychain locked');
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(local.calls('machines.remove').map((c) => c.params)).toEqual([
      { machineId: M1, revoke: true },
    ]);
    expect(machines.get(M1)).toBeUndefined();
  });

  it('remove: closes, revokes, clears the keychain even when the service fails, drops the entry', async () => {
    await setup([paired(M1, 'U')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const removed = vi.fn();
    machines.onRemoved(removed);
    local.handlers['machines.remove'] = () => {
      throw new RpcFail('INTERNAL');
    };
    const pending = machines.remove(M1);
    const assertion = expect(pending).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(local.calls('machines.remove')[0]?.params).toEqual({ machineId: M1, revoke: true });
    expect(tokens.clear).toHaveBeenCalledWith(M1);
    expect(machines.get(M1)).toBeUndefined();
    expect(removed).toHaveBeenCalledWith(M1);
  });

  it('machines.changed renames, reconnects on a new address and drops vanished machines', async () => {
    await setup([paired(M1, 'U'), paired(M2, 'V')], { [M1]: 't1', [M2]: 't2' });
    await vi.advanceTimersByTimeAsync(0);
    const removed = vi.fn();
    machines.onRemoved(removed);
    const before = remote(M1).sockets.length;
    local.push('machines.changed', [{ ...paired(M1, 'Renamed'), address: '10.0.0.9' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(machines.get(M1)?.name).toBe('Renamed');
    expect(machines.get(M1)?.address).toBe('10.0.0.9');
    expect(remote(M1).sockets.length).toBe(before + 1);
    expect(machines.get(M2)).toBeUndefined();
    expect(removed).toHaveBeenCalledWith(M2);
    local.push('machines.changed', [{ ...paired(M1, 'Again'), address: '10.0.0.9' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(remote(M1).sockets.length).toBe(before + 1);
  });

  it('rename and setAddress go through machines.update', async () => {
    await setup([paired(M1, 'U')], { [M1]: 't1' });
    await vi.advanceTimersByTimeAsync(0);
    local.handlers['machines.update'] = (p) => ({ ...paired(M1, 'U'), ...(p as object) });
    const r = machines.rename(M1, 'Box');
    await vi.advanceTimersByTimeAsync(0);
    await r;
    expect(machines.get(M1)?.name).toBe('Box');
    const a = machines.setAddress(M1, '10.1.1.1', 1234);
    await vi.advanceTimersByTimeAsync(0);
    await a;
    expect(machines.get(M1)).toMatchObject({ address: '10.1.1.1', port: 1234 });
  });

  it('remove during an in-flight unlock does not revive the client', async () => {
    await setup([], { [M1]: 'tok' });
    let releaseUnlock!: () => void;
    let releaseRemove!: () => void;
    local.handlers['machines.unlock'] = () => new Promise((r) => (releaseUnlock = () => r({})));
    local.handlers['machines.remove'] = () =>
      new Promise((r) => (releaseRemove = () => r({ revoked: true })));
    pairedList = [paired(M1, 'U')];
    local.push('machines.changed', pairedList);
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.unlock')).toHaveLength(1);
    // remove() is under way (entry still listed) when the unlock finishes.
    const pending = machines.remove(M1);
    const again = machines.remove(M1);
    expect(again).toBe(pending);
    await vi.advanceTimersByTimeAsync(0);
    expect(local.calls('machines.remove')).toHaveLength(1);
    expect(machines.get(M1)).toBeDefined();
    releaseUnlock();
    await vi.advanceTimersByTimeAsync(1000);
    expect(remote(M1).sockets).toHaveLength(0);
    releaseRemove();
    await pending;
    await vi.advanceTimersByTimeAsync(1000);
    expect(remote(M1).sockets).toHaveLength(0);
    expect(machines.get(M1)).toBeUndefined();
  });

  it('pair rollback also drops an entry a machines.changed event created meanwhile', async () => {
    await setup([]);
    tokens.set.mockImplementation(async () => {
      local.push('machines.changed', [paired(M1, 'U')]);
      await vi.advanceTimersByTimeAsync(0);
      throw new Error('keychain locked');
    });
    local.handlers['machines.pair'] = () => ({ machine: paired(M1, 'U'), token: 'tok' });
    const added = vi.fn();
    const removed = vi.fn();
    machines.onAdded(added);
    machines.onRemoved(removed);
    const pending = machines.pair({ address: 'a', code: 'C', deviceName: 'L' });
    const assertion = expect(pending).rejects.toThrow('keychain locked');
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(added).toHaveBeenCalledOnce();
    expect(removed).toHaveBeenCalledWith(M1);
    expect(machines.get(M1)).toBeUndefined();
    expect(local.calls('machines.remove')[0]?.params).toEqual({ machineId: M1, revoke: true });
    expect(remote(M1).sockets).toHaveLength(0);
  });

  it('a stopped or closed client reports closed, not open', async () => {
    await setup([paired(M1, 'U')], { [M1]: 'tok' });
    await vi.advanceTimersByTimeAsync(0);
    const client = machines.get(M1)!.client;
    remote(M1).drop(4409);
    expect(client.status).toBe('closed');
    expect(machines.get(M1)?.status).toBe('mismatch');
    const c2 = new ServiceClient({ WebSocketImpl: impl });
    const p = c2.connect(`ws://127.0.0.1:${LOCAL_PORT}`, 'local-token');
    await vi.advanceTimersByTimeAsync(0);
    await p;
    const seen: string[] = [];
    c2.onStatus((s) => seen.push(s));
    c2.close();
    expect(c2.status).toBe('closed');
    expect(seen).toEqual(['closed']);
  });
});
