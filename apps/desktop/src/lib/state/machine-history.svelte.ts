/**
 * Each machine's last 24 hours (the Machines window): what the app saw of its
 * load since it started, for every machine, and under it the machine's own
 * record, asked for while somebody looks at that machine.
 */
import {
  MACHINE_HISTORY_CAPABILITY,
  MachineHistorySchema,
  type MachineStats,
} from '@threadgarden/protocol';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { Range } from '../machines/graph';
import { LoadHistory, type Day } from '../machines/load-history';
import { RequestError } from '../service/client';
import type { MachineStatsState } from './machine-stats.svelte';
import type { MachineEntry, MachinesState } from './machines.svelte';

/** `none`: not asked for, as the machine keeps none, isn't connected or nobody looked. */
export type RecordState = 'none' | 'asking' | 'here' | 'failed';

/** The machine keeps a record of its own (its last hello says so, also while it is away). */
export const keepsRecord = (m: Pick<MachineEntry, 'info'>): boolean =>
  !!m.info?.capabilities.includes(MACHINE_HISTORY_CAPABILITY);

const NOTHING = new LoadHistory();

export class MachineHistoryState {
  /** What the window shows, for as long as the app runs. */
  range = $state<Range>('day');

  /** Set anew with each change, so that whoever read a machine's reads it again. */
  private loads = new SvelteMap<string, { of: LoadHistory }>();
  private records = new SvelteMap<string, RecordState>();
  /** The last request for each machine's record: an older one's answer is dropped. */
  private asked = new Map<string, symbol>();
  /** Who looks at which machine now. */
  private looks = new Set<{ id: string }>();
  private machines: Pick<MachinesState, 'get'> | null = null;
  private offs: (() => void)[] = [];

  init = (
    machines: Pick<MachinesState, 'get' | 'onRemoved'>,
    machineStats: Pick<MachineStatsState, 'onReading'>,
  ): void => {
    this.dispose();
    this.machines = machines;
    this.offs = [
      machineStats.onReading((id, s) => this.saw(id, s)),
      machines.onRemoved((id) => this.forget(id)),
    ];
  };

  dispose = (): void => {
    for (const off of this.offs) off();
    this.offs = [];
    this.machines = null;
    this.loads.clear();
    this.records.clear();
    this.asked.clear();
    this.looks.clear();
  };

  /**
   * Somebody looks at machine `id`: its record is asked for now, and whenever it
   * connects or its clock was set, until they stop.
   */
  show = (id: string): (() => void) =>
    untrack(() => {
      const client = this.machines?.get(id)?.client;
      if (!client) return () => {};
      const look = { id };
      this.looks.add(look);
      const off = client.onOpen(() => this.ask(id));
      this.ask(id);
      return () => {
        this.looks.delete(look);
        off();
      };
    });

  /** Asks once more, after it failed. */
  again = (id: string): void => this.ask(id);

  record = (id: string): RecordState => this.records.get(id) ?? 'none';

  /** The 24 hours up to `now`; changes with every reading and every record. */
  day = (id: string, now: number): Day => this.load(id).day(now);

  /** Since when the app has seen the machine's load itself (ms); null: it hasn't. */
  since = (id: string): number | null => this.load(id).since();

  private load = (id: string): LoadHistory => this.loads.get(id)?.of ?? NOTHING;

  private saw = (id: string, s: MachineStats): void => {
    const load = this.loads.get(id)?.of ?? new LoadHistory();
    const set = load.add(s, Date.now());
    this.loads.set(id, { of: load });
    if (set && [...this.looks].some((look) => look.id === id)) this.ask(id);
  };

  private ask = (id: string): void => {
    const m = this.machines?.get(id);
    if (!m || m.client.status !== 'open' || !keepsRecord(m)) return;
    const mine = Symbol();
    this.asked.set(id, mine);
    // What is there stays, also as far as anybody can tell, until the newer one is.
    const before = this.record(id) === 'here' ? 'here' : 'none';
    if (before === 'none') this.records.set(id, 'asking');
    m.client.request('machine.history', {}).then(
      (answer) => {
        if (this.asked.get(id) !== mine) return;
        // What a service sends is checked, as its readings are.
        const p = MachineHistorySchema.safeParse(answer);
        if (p.success) {
          const load = this.loads.get(id)?.of ?? new LoadHistory();
          load.take(p.data);
          this.loads.set(id, { of: load });
        }
        this.records.set(id, p.success ? 'here' : 'failed');
      },
      (e: unknown) => {
        if (this.asked.get(id) !== mine) return;
        // The link went: it is asked for again when the machine is back.
        const gone = e instanceof RequestError && e.code === 'DISCONNECTED';
        this.records.set(id, gone ? before : 'failed');
      },
    );
  };

  private forget = (id: string): void => {
    this.asked.delete(id);
    this.records.delete(id);
    this.loads.delete(id);
  };
}

export const machineHistory = new MachineHistoryState();
