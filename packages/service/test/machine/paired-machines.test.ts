import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/history/db.js';
import { ensureMachineAddresses, migrate } from '../../src/history/migrations.js';
import { PairedMachines } from '../../src/machine/paired-machines.js';

const db = openDb(join(mkdtempSync(join(tmpdir(), 'threadgarden-paired-')), 'db')).raw;
const fresh = (): PairedMachines => {
  db.exec('DELETE FROM machines');
  return new PairedMachines(db);
};
const ubuntu = {
  id: 'm-1',
  name: 'Ubuntu PC',
  address: '192.168.1.20',
  port: 47380,
  certPem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
  fingerprint: 'AB:CD',
  deviceId: 'd-1',
  addedAt: 1_000,
};

describe('paired machines', () => {
  it('stores machines in the order they were added, the certificate kept inside', () => {
    const m = fresh();
    m.add(ubuntu);
    m.add({ ...ubuntu, id: 'm-2', name: 'Mac', addedAt: 500 });
    expect(m.list().map((x) => x.id)).toEqual(['m-1', 'm-2']);
    expect(m.list()[0]).toEqual({
      id: 'm-1',
      name: 'Ubuntu PC',
      address: '192.168.1.20',
      port: 47380,
      fingerprint: 'AB:CD',
      addedAt: 1_000,
      addresses: ['192.168.1.20'],
      unlocked: false,
    });
    expect(m.get('m-1')).toMatchObject({ certPem: ubuntu.certPem, deviceId: 'd-1' });
    expect(m.get('nope')).toBeNull();
  });

  it('keeps tokens in memory only', () => {
    const m = fresh();
    m.add(ubuntu);
    expect(m.token('m-1')).toBeNull();
    m.unlock('m-1', 'a'.repeat(64));
    expect(m.token('m-1')).toBe('a'.repeat(64));
    expect(m.list()[0]?.unlocked).toBe(true);
    expect(JSON.stringify(db.prepare('SELECT * FROM machines').all())).not.toContain(
      'a'.repeat(64),
    );
    // A new instance (a restart) starts locked.
    expect(new PairedMachines(db).token('m-1')).toBeNull();
    expect(() => m.unlock('nope', 'b'.repeat(64))).toThrow();
  });

  it('updates the name and the address but keeps the pin', () => {
    const m = fresh();
    m.add(ubuntu);
    expect(m.update('m-1', { name: 'Den', address: 'ubuntu-pc.local', port: 1234 })).toMatchObject({
      name: 'Den',
      address: 'ubuntu-pc.local',
      port: 1234,
      fingerprint: 'AB:CD',
    });
    expect(m.update('m-1', {})).toMatchObject({ name: 'Den' });
    expect(m.get('m-1')?.certPem).toBe(ubuntu.certPem);
    expect(() => m.update('nope', { name: 'x' })).toThrow();
  });

  it('removes a machine and forgets its token', () => {
    const m = fresh();
    m.add(ubuntu);
    m.unlock('m-1', 'a'.repeat(64));
    m.remove('m-1');
    expect(m.list()).toEqual([]);
    expect(m.token('m-1')).toBeNull();
    m.add(ubuntu);
    expect(m.token('m-1')).toBeNull();
  });

  it('keeps extra addresses after the first', () => {
    const m = fresh();
    m.add(ubuntu);
    expect(m.update('m-1', { addresses: ['192.0.2.10', '100.64.0.7'] })).toMatchObject({
      address: '192.0.2.10',
      addresses: ['192.0.2.10', '100.64.0.7'],
    });
    expect(m.get('m-1')).toMatchObject({
      address: '192.0.2.10',
      addresses: ['192.0.2.10', '100.64.0.7'],
    });
    expect(m.update('m-1', { address: '192.0.2.11' })).toMatchObject({
      address: '192.0.2.11',
      addresses: ['192.0.2.11', '100.64.0.7'],
    });
    expect(m.list()[0]?.addresses).toEqual(['192.0.2.11', '100.64.0.7']);
  });

  it('gives an old database the column once', () => {
    const old = new DatabaseSync(':memory:');
    const last = (raw: DatabaseSync, n: number): boolean => {
      migrate(raw, n);
      return raw
        .prepare("PRAGMA table_info('machines')")
        .all()
        .some((c) => c.name === 'extra_addresses');
    };
    // The steps before the one that adds the column: the last count that lacks it.
    let before = 0;
    for (; before < 200; before++) {
      const probe = new DatabaseSync(':memory:');
      const has = last(probe, before + 1);
      probe.close();
      if (has) break;
    }
    migrate(old, before);
    old.exec(
      `INSERT INTO machines (id, name, address, port, cert_pem, fingerprint, device_id, added_at, sort)
       VALUES ('m-9', 'Wobble', 'wobble.local', 47380, 'pem', 'fp', 'd', 5, 0)`,
    );
    migrate(old);
    expect(() => ensureMachineAddresses(old)).not.toThrow();
    expect(new PairedMachines(old).list()).toMatchObject([
      { id: 'm-9', address: 'wobble.local', addresses: ['wobble.local'] },
    ]);
    old.close();
  });
});
