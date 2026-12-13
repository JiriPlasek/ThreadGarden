/**
 * Each machine's latest usage reading (memory, CPU, disk, uptime): asked once
 * when its link opens, then kept by the `machine.stats` event its service pushes.
 * A reading is dropped when the link goes, so a machine that is away shows none.
 */
import {
  MACHINE_STATS_CAPABILITY,
  MachineStatsSchema,
  type MachineStats,
} from '@threadgarden/protocol';
import type { ServiceClient } from '../service/client';
import { quietly } from './api';
import type { MachineEntry, MachinesState } from './machines.svelte';

export class MachineStatsState {
  private readings = $state<Record<string, MachineStats>>({});
  private followed = new Map<string, () => void>();
  private offs: (() => void)[] = [];
  private machines: Pick<MachinesState, 'local'> | null = null;

  reading = (id: string): MachineStats | null => this.readings[id] ?? null;

  /**
   * `local`: This PC's service. Its entry exists only after `machines.init`, and
   * its id changes once it has said hello, so it is followed through the client.
   */
  init = (
    machines: Pick<MachinesState, 'list' | 'onAdded' | 'onRemoved' | 'local'>,
    local?: ServiceClient,
  ): void => {
    this.dispose();
    this.machines = machines;
    for (const m of machines.list) if (!m.local) this.follow(m.id, m.client, () => m.id);
    if (local) this.follow('local', local, () => this.machines?.local?.id ?? null);
    this.offs.push(
      machines.onAdded((m: MachineEntry) => {
        if (!m.local) this.follow(m.id, m.client, () => m.id);
      }),
      machines.onRemoved((id) => this.forget(id)),
    );
  };

  dispose = (): void => {
    for (const off of this.followed.values()) off();
    this.followed.clear();
    for (const off of this.offs) off();
    this.offs = [];
    this.readings = {};
    this.machines = null;
  };

  /** `key` names the follow; `idOf` is the machine's id now (null: not known yet). */
  private follow = (key: string, client: ServiceClient, idOf: () => string | null): void => {
    if (this.followed.has(key)) return;
    // What a service sends is checked: a malformed reading is ignored.
    const keep = (s: unknown): void => {
      const p = MachineStatsSchema.safeParse(s);
      const id = idOf();
      if (p.success && id !== null) this.readings[id] = p.data;
    };
    const drop = (): void => {
      const id = idOf();
      if (id !== null) delete this.readings[id];
    };
    const capable = (): boolean =>
      !!client.hello?.machine?.capabilities.includes(MACHINE_STATS_CAPABILITY);
    const ask = (): void => {
      if (!capable()) return;
      quietly(client.request('machine.stats', {}).then(keep));
    };
    const offs = [
      client.on('machine.stats', keep),
      client.onOpen(ask),
      client.onStatus((s) => {
        if (s !== 'open') drop();
      }),
    ];
    this.followed.set(key, () => offs.forEach((off) => off()));
    if (client.status === 'open') ask();
  };

  private forget = (id: string): void => {
    this.followed.get(id)?.();
    this.followed.delete(id);
    delete this.readings[id];
  };
}

export const machineStats = new MachineStatsState();
