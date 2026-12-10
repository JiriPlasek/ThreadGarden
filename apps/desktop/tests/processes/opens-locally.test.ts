import type { MachineInfo } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { opensLocally, type MachineEntry } from '../../src/lib/state/machines.svelte';

const info = (over: Partial<MachineInfo> = {}): MachineInfo => ({
  id: 'x',
  name: 'wobble',
  platform: 'linux',
  headless: true,
  home: '/home/me',
  capabilities: [],
  ...over,
});

const machine = (over: Partial<MachineEntry>): MachineEntry =>
  ({
    id: 'm',
    name: 'wobble',
    address: '192.168.1.5',
    local: false,
    info: info(),
    ...over,
  }) as MachineEntry;

const state = (local: MachineEntry, ...paired: MachineEntry[]) => ({
  local,
  get: (id: string) => [local, ...paired].find((m) => m.id === id),
});

describe('opensLocally', () => {
  const pc = machine({ id: 'pc', local: true, info: info({ platform: 'win32', headless: false }) });

  it('This PC, and one not known yet, open locally', () => {
    expect(opensLocally(state(pc), 'pc')).toBe(true);
    expect(opensLocally(state(pc), 'nobody')).toBe(true);
  });

  it('a WSL worker opens locally when This PC is Windows', () => {
    const wsl = machine({ info: info({ host: 'wsl' }) });
    expect(opensLocally(state(pc, wsl), 'm')).toBe(true);
  });

  it('another machine, or a WSL worker when This PC is not Windows, does not', () => {
    expect(opensLocally(state(pc, machine({})), 'm')).toBe(false);
    const mac = machine({ id: 'pc', local: true, info: info({ platform: 'darwin' }) });
    const wsl = machine({ info: info({ host: 'wsl' }) });
    expect(opensLocally(state(mac, wsl), 'm')).toBe(false);
  });
});
