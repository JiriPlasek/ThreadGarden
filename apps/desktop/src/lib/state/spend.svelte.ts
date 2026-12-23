/**
 * What the work cost today and on the six days before (the bottom bar's
 * Spend), over every machine that is on: each one's own analytics, estimated
 * at API list prices. Asked only while somebody looks.
 */
import { AnalyticsSchema } from '@threadgarden/protocol';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { usd } from '../components/analytics/format';
import { RequestError, type ServiceClient } from '../service/client';
import type { MachineEntry, MachinesState } from './machines.svelte';
import { LOCAL_FALLBACK_ID } from './refs';

/** A machine is asked at most this often, whatever the reason. */
export const ASK_EVERY_MS = 60_000;
/** How often it looks whether a new day has begun, besides at midnight. */
const LOOK_EVERY_MS = 60_000;
const DAYS = 7;

/** "$14.20": with cents below $100, else as Analytics writes it (`usd`). */
export const dollars = (n: number): string => {
  const cents = n.toFixed(2);
  return n < 0.01 || Number(cents) >= 100 ? usd(n) : `$${cents}`;
};

/** "≈ $14.20"; a cost under a cent says by itself that it isn't exact. */
export const spendText = (n: number): string =>
  n > 0 && n < 0.01 ? dollars(n) : `≈ ${dollars(n)}`;

const pad = (n: number): string => String(n).padStart(2, '0');

/** The local days up to `now`'s, oldest first, named as services name them (`YYYY-MM-DD`). */
const daysUpTo = (now: Date): string[] =>
  Array.from({ length: DAYS }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS - 1 - i));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });

const costDays = AnalyticsSchema.shape.tokens.shape.costDays;

/** What each day cost, over the models with a price; null: the service doesn't say (an older one). */
const costByDay = (answer: unknown): Map<string, number> | null => {
  const { data } = costDays.safeParse(answer);
  if (!data) return null;
  const byDay = new Map<string, number>();
  for (const { day, values } of data) {
    byDay.set(
      day,
      values.reduce<number>((sum, v) => sum + (v ?? 0), byDay.get(day) ?? 0),
    );
  }
  return byDay;
};

/** This PC's id comes only with its service's hello, so it has a name of its own here. */
const keyOf = (m: MachineEntry): string => (m.local ? LOCAL_FALLBACK_ID : m.id);

type Timer = ReturnType<typeof setTimeout>;

/** One machine's service, and when it was last asked. */
type Source = { client: ServiceClient; askedAt: number; timer?: Timer; off: () => void };

export class SpendState {
  /** What each day cost on each machine that said so, by `keyOf`. */
  private costs = new SvelteMap<string, Map<string, number>>();
  private week = $state.raw(daysUpTo(new Date()));
  private machines = $state.raw<Pick<MachinesState, 'list'> | null>(null);
  private sources = new Map<string, Source>();
  private offs: (() => void)[] = [];
  private watchers = 0;
  private dayTimer: Timer | undefined;

  /** The last seven local days, today last; null until one machine said what its work cost. */
  readonly days = $derived.by((): { day: string; cost: number }[] | null => {
    const all = [...this.costs.values()];
    if (all.length === 0) return null;
    return this.week.map((day) => ({
      day,
      cost: all.reduce((sum, byDay) => sum + (byDay.get(day) ?? 0), 0),
    }));
  });

  /** The machines not counted: off, without an answer yet, or too old to say what they cost. */
  readonly missing = $derived.by((): string[] =>
    (this.machines?.list ?? []).filter((m) => !this.costs.has(keyOf(m))).map((m) => m.id),
  );

  /** `local`: This PC's service, whose entry in the list comes later. */
  init = (
    machines: Pick<MachinesState, 'list' | 'onAdded' | 'onRemoved' | 'local'>,
    local: ServiceClient,
  ): void => {
    this.dispose();
    this.machines = machines;
    this.follow(LOCAL_FALLBACK_ID, local);
    const follow = (m: MachineEntry): void => {
      if (!m.local) this.follow(m.id, m.client);
    };
    for (const m of machines.list) follow(m);
    this.offs.push(machines.onAdded(follow), machines.onRemoved(this.unfollow));
    // Somebody looked already before it was wired.
    if (this.watchers > 0) this.turnDays();
  };

  dispose = (): void => {
    for (const key of [...this.sources.keys()]) this.unfollow(key);
    for (const off of this.offs) off();
    this.offs = [];
    clearTimeout(this.dayTimer);
    this.machines = null;
  };

  /** Somebody looks at the costs: they are kept up to date until every such look has ended. */
  watch = (): (() => void) => {
    this.watchers++;
    if (this.watchers === 1) {
      // What it reads here is no reason to start a caller's effect over.
      untrack(() => {
        this.turnDays();
        for (const [key, s] of this.sources) this.want(key, s);
      });
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.watchers--;
      if (this.watchers > 0) return;
      clearTimeout(this.dayTimer);
      for (const s of this.sources.values()) this.unschedule(s);
    };
  };

  /**
   * Moves the days on at local midnight: today starts at nothing. It looks
   * every minute besides, as a timer for midnight is late by all the time the
   * PC slept before it.
   */
  private turnDays = (): void => {
    const now = new Date();
    const week = daysUpTo(now);
    if (week.at(-1) !== this.week.at(-1)) this.week = week;
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    clearTimeout(this.dayTimer);
    this.dayTimer = setTimeout(this.turnDays, Math.min(LOOK_EVERY_MS, midnight - now.getTime()));
  };

  private follow = (key: string, client: ServiceClient): void => {
    if (this.sources.has(key)) return;
    const want = (): void => this.want(key, s);
    const offs = [
      client.onOpen(want),
      client.on('sessions.changed', want),
      client.onStatus((status) => {
        if (status !== 'open') this.drop(key, s);
      }),
    ];
    const s: Source = { client, askedAt: -Infinity, off: () => offs.forEach((off) => off()) };
    this.sources.set(key, s);
    want();
  };

  private unfollow = (key: string): void => {
    const s = this.sources.get(key);
    if (!s) return;
    s.off();
    this.sources.delete(key);
    this.drop(key, s);
  };

  /** The machine went, and what it said with it: only machines that are on are counted. */
  private drop = (key: string, s: Source): void => {
    this.unschedule(s);
    this.costs.delete(key);
  };

  private unschedule = (s: Source): void => {
    clearTimeout(s.timer);
    s.timer = undefined;
  };

  /** What the machine said may be out of date: asked now, or once the minute since the last time is over. */
  private want = (key: string, s: Source): void => {
    if (this.watchers === 0 || s.client.status !== 'open' || s.timer !== undefined) return;
    // At most the minute: this PC's clock may have been set back meanwhile.
    const wait = Math.min(ASK_EVERY_MS, s.askedAt + ASK_EVERY_MS - Date.now());
    if (wait <= 0) void this.ask(key, s);
    else {
      s.timer = setTimeout(() => {
        s.timer = undefined;
        void this.ask(key, s);
      }, wait);
    }
  };

  private ask = async (key: string, s: Source): Promise<void> => {
    s.askedAt = Date.now();
    try {
      const { tokens } = await s.client.request('analytics.get', { range: '7d' });
      // Removed meanwhile.
      if (this.sources.get(key) !== s) return;
      const byDay = costByDay(tokens?.costDays);
      if (byDay) this.costs.set(key, byDay);
      else this.costs.delete(key);
    } catch (e) {
      // It never went out (the link is down for a moment): the next open asks.
      if (e instanceof RequestError && e.unsent) s.askedAt = -Infinity;
      else this.want(key, s);
    }
  };
}

export const spend = new SpendState();
