/**
 * How long each paired machine takes to answer (the bottom bar's Connection):
 * a `machine.stats` request, timed. The machine answers it from memory and
 * doesn't count it as activity, so it measures the delay the user feels and
 * keeps nothing awake. Only while somebody looks.
 */
import type { UsageTone } from '../format/machine-usage';
import { RequestError, type ServiceClient } from '../service/client';
import { reportsLoad } from './machine-stats.svelte';
import type { MachineEntry, MachinesState } from './machines.svelte';

/** Each machine is timed this often. */
export const PING_EVERY_MS = 15_000;
/** A ping that has waited this long reads "no answer", until one is answered. */
export const NO_ANSWER_MS = 5_000;
/** One that seems to have waited longer was slept through: a request gives up after 30 s. */
const SLEPT_MS = 30_000;
/** The middle one of this many is shown, so a single slow answer changes nothing. */
const KEPT = 3;

const AMBER_MS = 150;
const RED_MS = 500;

/** Whole milliseconds, or no answer for `NO_ANSWER_MS`. */
export type Ping = number | 'none';

export const pingTone = (p: Ping): UsageTone =>
  p === 'none' || p >= RED_MS ? 'red' : p >= AMBER_MS ? 'amber' : 'neutral';

export const pingText = (p: Ping): string => (p === 'none' ? 'no answer' : `${p} ms`);

type Timer = ReturnType<typeof setTimeout>;

/** One machine's link and what was measured on it. */
type Link = {
  id: string;
  client: ServiceClient;
  /** The last `KEPT` times since measuring began, oldest first. */
  times: number[];
  /** The ping under way (its own token); null: none. */
  sent: symbol | null;
  /** Another one was due while it was. */
  due: boolean;
  next?: Timer;
  wait?: Timer;
  off: () => void;
};

const monotonic = (): number => performance.now();

/** The machine answered, if only to refuse: not a request that got no answer or never went out. */
const isAnswer = (e: unknown): boolean =>
  e instanceof RequestError && e.code !== 'DISCONNECTED' && e.code !== 'TIMEOUT';

export class MachinePings {
  private shown = $state<Record<string, Ping>>({});
  private links = new Map<string, Link>();
  private offs: (() => void)[] = [];
  private clock = monotonic;
  private watchers = 0;
  private visible = true;

  /** The machine's ping; null: not known yet (also This PC, and a machine that is off). */
  of = (id: string): Ping | null => this.shown[id] ?? null;

  /**
   * `doc`: whose `visibilitychange` says whether anyone can see it (default
   * `document`; null: always). `clock`: a time that only ever goes forward.
   */
  init = (
    machines: Pick<MachinesState, 'list' | 'onAdded' | 'onRemoved'>,
    o: { doc?: Document | null; clock?: () => number } = {},
  ): void => {
    this.dispose();
    this.clock = o.clock ?? monotonic;
    const doc = o.doc === undefined ? (globalThis.document ?? null) : o.doc;
    if (doc) {
      const look = (): void => this.turn(() => (this.visible = doc.visibilityState !== 'hidden'));
      look();
      doc.addEventListener('visibilitychange', look);
      this.offs.push(() => doc.removeEventListener('visibilitychange', look));
    }
    const follow = (m: MachineEntry): void => {
      if (!m.local) this.follow(m.id, m.client);
    };
    for (const m of machines.list) follow(m);
    this.offs.push(machines.onAdded(follow), machines.onRemoved(this.unfollow));
  };

  dispose = (): void => {
    for (const id of [...this.links.keys()]) this.unfollow(id);
    for (const off of this.offs) off();
    this.offs = [];
    this.visible = true;
  };

  /** Somebody looks at the pings: they are measured until every such look has ended. */
  watch = (): (() => void) => {
    this.turn(() => this.watchers++);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.turn(() => this.watchers--);
      // A machine's card shows its ping whoever watches: one nobody renews says what is not so.
      if (this.watchers === 0) for (const l of this.links.values()) this.forget(l);
    };
  };

  private get measuring(): boolean {
    return this.watchers > 0 && this.visible;
  }

  /** Makes a change that may start the measuring, or stop it. */
  private turn = (change: () => void): void => {
    const was = this.measuring;
    change();
    if (this.measuring === was) return;
    for (const l of this.links.values()) {
      clearTimeout(l.next);
      // What is shown stays until the first new time, which then counts alone:
      // the ones from hours ago say nothing about now.
      l.times = [];
      this.ping(l);
    }
  };

  private follow = (id: string, client: ServiceClient): void => {
    if (this.links.has(id)) return;
    const offs = [
      client.onOpen(() => this.ping(l)),
      client.onStatus((s) => {
        if (s !== 'open') this.forget(l);
      }),
    ];
    const l: Link = {
      id,
      client,
      times: [],
      sent: null,
      due: false,
      off: () => offs.forEach((off) => off()),
    };
    this.links.set(id, l);
    this.ping(l);
  };

  private unfollow = (id: string): void => {
    const l = this.links.get(id);
    if (!l) return;
    l.off();
    this.forget(l);
    this.links.delete(id);
  };

  /** Its link isn't open, or nobody looks: nothing measured on it holds any more. */
  private forget = (l: Link): void => {
    clearTimeout(l.next);
    clearTimeout(l.wait);
    l.times = [];
    l.sent = null;
    l.due = false;
    delete this.shown[l.id];
  };

  /** Times the machine now, and again in `PING_EVERY_MS`; never two at a time. */
  private ping = (l: Link): void => {
    if (!this.measuring || l.client.status !== 'open' || !reportsLoad(l.client)) return;
    if (l.sent) {
      l.due = true;
      return;
    }
    l.due = false;
    clearTimeout(l.next);
    l.next = setTimeout(() => this.ping(l), PING_EVERY_MS);
    const token = (l.sent = Symbol());
    const began = this.clock();
    const waited = (): number => this.clock() - began;
    l.wait = setTimeout(() => {
      // Overdue by far: the PC slept, and the machine had no 5 s to answer in yet.
      if (waited() <= SLEPT_MS) this.shown[l.id] = 'none';
    }, NO_ANSWER_MS);
    const over = (answered: boolean): void => {
      // The link went meanwhile, and what it had measured with it.
      if (l.sent !== token) return;
      l.sent = null;
      clearTimeout(l.wait);
      const ms = waited();
      const slept = ms > SLEPT_MS;
      if (answered && !slept) l.times = [...l.times, Math.max(1, Math.round(ms))].slice(-KEPT);
      if (answered) this.show(l);
      if (l.due || slept) this.ping(l);
    };
    l.client.request('machine.stats', {}).then(
      () => over(true),
      (e: unknown) => over(isAnswer(e)),
    );
  };

  /** Shows the middle one of the times (the lower of two). */
  private show = (l: Link): void => {
    const middle = [...l.times].sort((a, b) => a - b)[(l.times.length - 1) >> 1];
    if (middle === undefined) delete this.shown[l.id];
    else this.shown[l.id] = middle;
  };
}

export const pings = new MachinePings();
