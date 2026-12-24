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
import { figurePercent, LOAD_FIGURES, USAGE_AMBER, type LoadFigure } from '../format/machine-usage';
import type { ServiceClient } from '../service/client';
import { quietly } from './api';
import type { MachineEntry, MachinesState } from './machines.svelte';

/** A figure that was high (`USAGE_AMBER`) counts as high until it was below this… */
export const CALM_BELOW = 75;
/** …for this long: a CPU that jumps about must not make the bottom bar jump. */
export const CALM_MS = 60_000;

const NONE: readonly LoadFigure[] = [];

/** The machine's service answers `machine.stats` (its last hello says so). */
export const reportsLoad = (client: Pick<ServiceClient, 'hello'>): boolean =>
  !!client.hello?.machine?.capabilities.includes(MACHINE_STATS_CAPABILITY);

export class MachineStatsState {
  private readings = $state<Record<string, MachineStats>>({});
  private highs = $state<Record<string, readonly LoadFigure[]>>({});
  /** Since when each figure is below `CALM_BELOW`, by machine. */
  private calmSince = new Map<string, Partial<Record<LoadFigure, number>>>();
  private followed = new Map<string, () => void>();
  private offs: (() => void)[] = [];
  private machines: Pick<MachinesState, 'local'> | null = null;
  private readonly listeners = new Set<(id: string, s: MachineStats) => void>();

  reading = (id: string): MachineStats | null => this.readings[id] ?? null;

  /** Calls `cb` with every reading as it arrives, whichever machine it is of. */
  onReading = (cb: (id: string, s: MachineStats) => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /**
   * The machine's figures at 80 % or more, each kept until it was below 75 %
   * for a minute: what the bottom bar writes out beside its little bars.
   */
  high = (id: string): readonly LoadFigure[] => this.highs[id] ?? NONE;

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
    this.highs = {};
    this.calmSince.clear();
    this.machines = null;
  };

  /** `key` names the follow; `idOf` is the machine's id now (null: not known yet). */
  private follow = (key: string, client: ServiceClient, idOf: () => string | null): void => {
    if (this.followed.has(key)) return;
    // What a service sends is checked: a malformed reading is ignored.
    const keep = (s: unknown): void => {
      const p = MachineStatsSchema.safeParse(s);
      const id = idOf();
      if (!p.success || id === null) return;
      this.readings[id] = p.data;
      this.judge(id, p.data);
      for (const cb of this.listeners) cb(id, p.data);
    };
    const ask = (): void => {
      if (!reportsLoad(client)) return;
      quietly(client.request('machine.stats', {}).then(keep));
    };
    const offs = [
      client.on('machine.stats', keep),
      client.onOpen(ask),
      client.onStatus((s) => {
        const id = idOf();
        if (s !== 'open' && id !== null) this.drop(id);
      }),
    ];
    this.followed.set(key, () => offs.forEach((off) => off()));
    if (client.status === 'open') ask();
  };

  /**
   * Which figures are high after a new reading. It goes by when the reading
   * arrived (the machine's own clock may differ), and without a timer: what the
   * bar shows changes with a reading or not at all. A figure that couldn't be
   * read counts as low, so a reading without it changes nothing at once, and
   * one that is gone for good doesn't stay high.
   */
  private judge = (id: string, s: MachineStats): void => {
    const now = Date.now();
    const before = this.high(id);
    const since = this.calmSince.get(id) ?? {};
    this.calmSince.set(id, since);
    const high = LOAD_FIGURES.filter((figure) => {
      const percent = figurePercent(s, figure) ?? 0;
      if (percent >= CALM_BELOW) {
        delete since[figure];
        return percent >= USAGE_AMBER || before.includes(figure);
      }
      // Never a time ahead: this PC's clock may have been set back meanwhile.
      const from = (since[figure] = Math.min(since[figure] ?? now, now));
      return before.includes(figure) && now - from < CALM_MS;
    });
    if (high.length !== before.length || high.some((f, i) => f !== before[i]))
      this.highs[id] = high;
  };

  private drop = (id: string): void => {
    delete this.readings[id];
    delete this.highs[id];
    this.calmSince.delete(id);
  };

  private forget = (id: string): void => {
    this.followed.get(id)?.();
    this.followed.delete(id);
    this.drop(id);
  };
}

export const machineStats = new MachineStatsState();
