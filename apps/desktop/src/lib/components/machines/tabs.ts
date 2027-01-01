/** Which tabs a machine's detail in Settings → Machines has. */
import { MEMORY_LIMIT_CAPABILITY, POWER_CAPABILITY } from '@threadgarden/protocol';
import { supportsAutoResume, supportsChatThreads } from '#lib/projects.js';
import type { MachineEntry } from '#lib/state/machines.svelte.js';
import type { PowerState } from '#lib/state/power.svelte.js';

export type MachineTab = 'connection' | 'power' | 'memory' | 'updates' | 'chats' | 'phone';

export const TAB_LABELS: Record<MachineTab, string> = {
  connection: 'Connection',
  power: 'Power',
  memory: 'Memory',
  updates: 'Updates',
  chats: 'Chats',
  phone: 'Phone',
};

/**
 * The machine offers power control. Before it has answered this session its
 * capabilities are not known: a stored configuration (or one being removed)
 * shows it has them, as the ⏻ menu assumes.
 */
export const hasPowerControl = (
  m: MachineEntry,
  power: Pick<PowerState, 'config' | 'pendingRemoval'>,
): boolean =>
  m.info
    ? m.info.capabilities.includes(POWER_CAPABILITY)
    : power.config(m.id) !== null || power.pendingRemoval(m.id);

/**
 * This PC: Phone (its own updates are in Settings → Updates; the phone lists
 * no This PC). A paired machine: Connection, Power when it has power control
 * (always on the phone, which keeps plug details of its own), Memory when its
 * memory limit can be changed (Linux), Updates, and
 * Chats when it offers auto-resume or coordinator threads.
 */
export const tabsFor = (
  m: MachineEntry,
  o: { phone: boolean; hasPower: boolean },
): MachineTab[] => {
  if (m.local) return o.phone ? [] : ['phone'];
  return [
    'connection',
    ...(o.phone || o.hasPower ? (['power'] as const) : []),
    ...(m.info?.capabilities.includes(MEMORY_LIMIT_CAPABILITY) ? (['memory'] as const) : []),
    'updates',
    ...(supportsAutoResume(m) || supportsChatThreads(m) ? (['chats'] as const) : []),
  ];
};
