import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELAY_CLOSE } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../../src/history/db.js';
import { DeviceRegistry } from '../../src/machine/devices.js';
import { PairedMachines } from '../../src/machine/paired-machines.js';
import { registerMachineHandlers } from '../../src/server/handlers/machines.js';
import { Router } from '../../src/server/router.js';

const setup = () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'threadgarden-update-')), 'db'));
  const paired = new PairedMachines(db.raw);
  paired.add({
    id: 'm-1',
    name: 'Wobble',
    address: '192.0.2.10',
    port: 47380,
    certPem: 'pem',
    fingerprint: 'fp',
    deviceId: 'd-1',
    addedAt: 0,
  });
  const relay = { drop: vi.fn() };
  const router = new Router();
  registerMachineHandlers(router, {
    db,
    devices: new DeviceRegistry(db.raw),
    identity: () => ({
      id: 'self',
      name: 'This PC',
      platform: 'linux',
      headless: false,
      home: '',
      capabilities: [],
    }),
    paired,
    relay,
  });
  let id = 1;
  const call = (method: string, params: unknown) =>
    router.dispatch({ id: id++, method, params }, { clientId: 'c', origin: 'local' });
  return { call, relay };
};

describe('machines.update addresses', () => {
  it("a new address list restarts the machine's relays", async () => {
    const t = setup();
    const set = (addresses: string[]) => t.call('machines.update', { machineId: 'm-1', addresses });
    expect(await set(['192.0.2.10', '100.64.0.7'])).toMatchObject({
      result: { address: '192.0.2.10', addresses: ['192.0.2.10', '100.64.0.7'] },
    });
    expect(t.relay.drop).toHaveBeenCalledTimes(1);
    expect(t.relay.drop).toHaveBeenCalledWith('m-1', RELAY_CLOSE.unreachable);
    await set(['192.0.2.10', '100.64.0.7']);
    expect(t.relay.drop).toHaveBeenCalledTimes(1);
    await set(['100.64.0.7', '192.0.2.10']);
    expect(t.relay.drop).toHaveBeenCalledTimes(2);
    expect(await t.call('machines.list', {})).toMatchObject({
      result: [{ address: '100.64.0.7', addresses: ['100.64.0.7', '192.0.2.10'] }],
    });
  });

  it('refuses the same address twice', async () => {
    const t = setup();
    expect(
      await t.call('machines.update', {
        machineId: 'm-1',
        addresses: ['desk.local', 'Desk.local'],
      }),
    ).toMatchObject({ error: { code: 'INVALID_PARAMS' } });
    expect(t.relay.drop).not.toHaveBeenCalled();
  });

  it('refuses a lone address that is one of the extras', async () => {
    const t = setup();
    await t.call('machines.update', { machineId: 'm-1', addresses: ['192.0.2.10', 'desk.local'] });
    t.relay.drop.mockClear();
    expect(
      await t.call('machines.update', { machineId: 'm-1', address: '  Desk.LOCAL ' }),
    ).toMatchObject({
      error: { code: 'INVALID_PARAMS', message: 'Each address only once.' },
    });
    expect(t.relay.drop).not.toHaveBeenCalled();
    expect(await t.call('machines.list', {})).toMatchObject({
      result: [{ address: '192.0.2.10', addresses: ['192.0.2.10', 'desk.local'] }],
    });
  });

  it('allows a lone address equal to the first', async () => {
    const t = setup();
    await t.call('machines.update', { machineId: 'm-1', addresses: ['192.0.2.10', 'desk.local'] });
    expect(
      await t.call('machines.update', { machineId: 'm-1', address: '192.0.2.10' }),
    ).toMatchObject({
      result: { addresses: ['192.0.2.10', 'desk.local'] },
    });
  });

  it('the list wins when address and addresses are both given', async () => {
    const t = setup();
    await t.call('machines.update', { machineId: 'm-1', addresses: ['192.0.2.10', 'desk.local'] });
    expect(
      await t.call('machines.update', {
        machineId: 'm-1',
        address: 'desk.local',
        addresses: ['10.0.0.1', 'desk.local'],
      }),
    ).toMatchObject({ result: { address: '10.0.0.1', addresses: ['10.0.0.1', 'desk.local'] } });
  });
});
