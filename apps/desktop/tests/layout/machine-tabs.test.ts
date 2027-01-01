import {
  AUTO_RESUME_CAPABILITY,
  CHAT_THREADS_CAPABILITY,
  MEMORY_LIMIT_CAPABILITY,
  POWER_CAPABILITY,
} from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { hasPowerControl, tabsFor } from '../../src/lib/components/machines/tabs';
import type { MachineEntry } from '../../src/lib/state/machines.svelte';
import { machineInfo } from './harness';

const entry = (
  o: { local?: boolean; platform?: 'linux' | 'win32' | 'darwin'; caps?: string[] } = {},
): MachineEntry =>
  ({
    id: 'm',
    name: 'Ubuntu PC',
    address: '192.168.1.5',
    port: 47380,
    local: o.local ?? false,
    status: 'on',
    info: {
      ...machineInfo('m', 'ubuntu-pc', o.caps ?? ['remote']),
      platform: o.platform ?? 'linux',
    },
    version: '0.17.1',
    canUpdate: true,
  }) as unknown as MachineEntry;

const desktop = (hasPower: boolean) => ({ phone: false, hasPower });

describe('tabsFor', () => {
  it('This PC has only Phone', () => {
    expect(tabsFor(entry({ local: true }), desktop(false))).toEqual(['phone']);
  });

  it('a Linux machine with power has all four', () => {
    const m = entry({ caps: ['remote', POWER_CAPABILITY, AUTO_RESUME_CAPABILITY] });
    expect(tabsFor(m, desktop(true))).toEqual(['connection', 'power', 'updates', 'chats']);
  });

  it('a machine whose memory limit can be changed has Memory', () => {
    const m = entry({ caps: ['remote', POWER_CAPABILITY, MEMORY_LIMIT_CAPABILITY] });
    expect(tabsFor(m, desktop(true))).toEqual(['connection', 'power', 'memory', 'updates']);
  });

  it('a Windows machine without power has no Power tab', () => {
    const m = entry({ platform: 'win32', caps: ['remote', AUTO_RESUME_CAPABILITY] });
    expect(tabsFor(m, desktop(false))).toEqual(['connection', 'updates', 'chats']);
  });

  it('shows Chats when threads alone are supported, also on the phone', () => {
    const machine = entry({ caps: ['remote', CHAT_THREADS_CAPABILITY] });
    for (const phone of [false, true]) {
      expect(tabsFor(machine, { phone, hasPower: false })).toContain('chats');
    }
  });

  it('a machine with neither chat capability has no Chats tab', () => {
    expect(tabsFor(entry({ caps: ['remote', POWER_CAPABILITY] }), desktop(true))).toEqual([
      'connection',
      'power',
      'updates',
    ]);
  });

  it('on the phone, Power is always there (its own plug details)', () => {
    expect(tabsFor(entry(), { phone: true, hasPower: false })).toEqual([
      'connection',
      'power',
      'updates',
    ]);
  });
});

describe('hasPowerControl', () => {
  const power = (config: boolean, pending = false) => ({
    config: () => (config ? ({} as never) : null),
    pendingRemoval: () => pending,
  });

  it('follows the hello once the machine has answered', () => {
    expect(hasPowerControl(entry({ caps: ['remote', POWER_CAPABILITY] }), power(false))).toBe(true);
    expect(hasPowerControl(entry(), power(true))).toBe(false);
  });

  it('before an answer, a stored switch or a pending removal says so', () => {
    const silent = { ...entry(), info: null } as MachineEntry;
    expect(hasPowerControl(silent, power(false))).toBe(false);
    expect(hasPowerControl(silent, power(true))).toBe(true);
    expect(hasPowerControl(silent, power(false, true))).toBe(true);
  });
});
