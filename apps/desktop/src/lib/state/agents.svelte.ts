import type { ChatStatus, ChatSummary } from '@threadgarden/protocol';
import { quietly, type Api } from './api';
import { mergeSorted, type MachineChat } from './merged-list.svelte';
import { chatKey, LOCAL_FALLBACK_ID } from './refs';
import type { Scopes } from './scope';
import { applyManualOrder, moveBefore } from './strip-order';

/** More agents than this at once is not a realistic workload; the bottom bar shows what fits. */
export const AGENTS_LIMIT = 200;

/**
 * `uiState` key of the agents' order once the user dragged a chip: chat keys
 * (see `refs.ts`). Stored on the local service (the layout belongs to this desktop).
 */
export const AGENTS_ORDER_KEY = 'agents.order';

/** One machine's part of the list. */
type Feed = {
  machineId: () => string;
  api: Api;
  /** This PC's: always asked (a failure surfaces), kept while disconnected. */
  local: boolean;
  items: MachineChat[];
  inflight: Promise<void> | null;
  again: boolean;
  offs: (() => void)[];
};

/**
 * Every running agent across all projects (the bottom bar's Running agents; spec §6.1, Ruling R21):
 * every live Threadgarden chat (needs you, working, idle) plus external sessions that
 * need the user or are working, ordered needs-you → working → idle. With paired
 * machines (`follow`), the agents of every connected machine, each with its machine.
 * Once the user dragged a chip, their order wins (`applyManualOrder`): the chats
 * they placed first, any other after them in the automatic order.
 */
export class AgentsState {
  items = $state.raw<MachineChat[]>([]);
  needsYou = $derived(this.items.filter((s) => s.status === 'needsYou').length);

  /** This PC first, then the paired machines in the order they appeared. */
  private feeds: Feed[] = [];
  private localFeed: Feed | null = null;
  /** The agents in the automatic order (needs-you → working → idle). */
  private auto: MachineChat[] = [];
  /** The chat keys in the order the user dragged the chips into; null until the first drag. */
  private order: string[] | null = null;

  /** This PC's client; `machineId` names This PC in `items` (default `local`). */
  init = (api: Api, o: { machineId?: () => string } = {}): void => {
    this.localFeed = this.add(api, o.machineId ?? (() => LOCAL_FALLBACK_ID), true);
  };

  /** Loads the order the user last dragged the chips into; none (or unreadable): the automatic one. */
  restoreOrder = async (): Promise<void> => {
    const api = this.localFeed?.api;
    if (!api) return;
    try {
      const { value } = await api.request('uiState.get', { key: AGENTS_ORDER_KEY });
      if (!Array.isArray(value) || !value.every((k) => typeof k === 'string')) return;
      this.order = value;
      this.show();
    } catch {
      // The automatic order; the user's is a convenience.
    }
  };

  /**
   * Moves the chip of `key` to just before `before`'s (null: to the end), as a
   * drag goes on: the list as shown becomes the user's order. Saved by `saveOrder`.
   */
  moveBefore = (key: string, before: string | null): void => {
    const shown = this.items.map(chatKey);
    const next = moveBefore(shown, key, before);
    if (next === shown) return;
    this.order = next;
    this.show();
  };

  /** A drag ended: the whole order as shown is the one to keep (chats gone from it drop out). */
  saveOrder = (): void => {
    const api = this.localFeed?.api;
    if (this.order === null || !api) return;
    this.order = this.items.map(chatKey);
    quietly(api.request('uiState.set', { key: AGENTS_ORDER_KEY, value: this.order }));
  };

  /** Lists every paired machine's agents too, while it is connected. */
  follow = (scopes: Pick<Scopes, 'observe'>): (() => void) =>
    scopes.observe(
      (scope) => {
        const feed = this.add(scope.api, () => scope.machineId, false);
        return () => this.remove(feed);
      },
      { paired: true },
    );

  /** This PC's agents: what restarting the service and quitting stop (This PC's service only). */
  get local(): MachineChat[] {
    const id = this.localFeed?.machineId();
    return this.items.filter((a) => a.machineId === id);
  }

  /** Re-fetches the lists of This PC and every connected machine; overlapping calls coalesce per machine. */
  refresh = async (): Promise<void> => {
    await Promise.all(
      this.feeds.filter((f) => f.local || f.api.status === 'open').map(this.refreshFeed),
    );
  };

  /**
   * "Stop all work": stops the work on This PC and every connected machine
   * (each asked at once); a failure is rethrown once every machine answered.
   */
  stopAll = async (): Promise<number> => {
    const feeds = this.feeds.filter((f) => f.local || f.api.status === 'open');
    const done = await Promise.allSettled(
      feeds.map(async (feed) => {
        const { stopped } = await feed.api.request('work.stopAll', {});
        quietly(this.refreshFeed(feed));
        return stopped;
      }),
    );
    const failed = done.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return done.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value : 0), 0);
  };

  private add = (api: Api, machineId: () => string, local: boolean): Feed => {
    const feed: Feed = { machineId, api, local, items: [], inflight: null, again: false, offs: [] };
    this.feeds.push(feed);
    const refresh = () => quietly(this.refreshFeed(feed));
    feed.offs.push(
      api.on('sessions.changed', refresh),
      api.on('external.changed', refresh),
      api.on('chat.status', (e) => {
        const cur = feed.items.find((s) => s.sessionId === e.sessionId);
        // Header-only events (cost, model, …) do not change the list.
        if (
          cur ? cur.status === e.status && cur.waitingFor === e.waitingFor : e.status === 'history'
        ) {
          return;
        }
        refresh();
      }),
      api.onOpen(() => this.refreshFeed(feed)),
    );
    if (!local) {
      // A machine that drops takes its agents along (nothing is known of them meanwhile).
      feed.offs.push(
        api.onStatus((s) => {
          if (s === 'open' || feed.items.length === 0) return;
          feed.items = [];
          this.merge();
        }),
      );
    }
    if (api.status === 'open') refresh();
    return feed;
  };

  private remove = (feed: Feed): void => {
    for (const off of feed.offs) off();
    this.feeds = this.feeds.filter((f) => f !== feed);
    this.merge();
  };

  /** One machine's rows as they are; several machines' merged by group, then recency. */
  private merge = (): void => {
    const [only, ...more] = this.feeds;
    this.auto =
      only && more.length === 0
        ? only.items
        : mergeSorted(
            this.feeds.map((f) => f.items),
            byGroup,
          );
    this.show();
  };

  /** The list as shown: the automatic order, the user's first once they dragged a chip. */
  private show = (): void => {
    this.items = applyManualOrder(this.auto, this.order);
  };

  /** Re-fetches one machine's lists; overlapping calls coalesce into one trailing fetch. */
  private refreshFeed = (feed: Feed): Promise<void> => {
    if (feed.inflight) {
      feed.again = true;
      return feed.inflight;
    }
    const { api } = feed;
    feed.inflight = (async () => {
      try {
        do {
          feed.again = false;
          // "Needs you" and "Running" span every project (hidden ones too) and
          // bucket. The first page of a bucket place starts with its live and
          // external sessions, which is where idle live chats come from: Active
          // and On hold, not Archived (v1.2 §3: archived chats leave the list).
          // That is the status order's first page, so these ask for no `order`.
          const [needsYou, running, active, onHold] = await Promise.all([
            api.request('sessions.list', { place: { kind: 'needsYou' }, limit: AGENTS_LIMIT }),
            api.request('sessions.list', { place: { kind: 'running' }, limit: AGENTS_LIMIT }),
            api.request('sessions.list', { place: { kind: 'active' }, limit: 1 }),
            api.request('sessions.list', { place: { kind: 'onHold' }, limit: 1 }),
          ]);
          // A machine removed meanwhile.
          if (!this.feeds.includes(feed)) return;
          const machineId = feed.machineId();
          feed.items = mergeAgents([
            ...needsYou.items,
            ...running.items,
            ...active.items,
            ...onHold.items,
          ]).map((s) => ({ ...s, machineId }));
          this.merge();
        } while (feed.again);
      } finally {
        feed.inflight = null;
      }
    })();
    return feed.inflight;
  };
}

const GROUP: Partial<Record<ChatStatus, number>> = { needsYou: 0, working: 1, idle: 2 };

/** Belongs in the list: live Threadgarden chats that are not paused or failed, external ones that need you or work. */
const isAgent = (s: ChatSummary): boolean =>
  s.external ? s.status === 'needsYou' || s.status === 'working' : s.live && s.status in GROUP;

/**
 * The list's rows: each chat once (the last report wins, the lists may race a
 * status change), grouped needs-you → working → idle, otherwise in the
 * service's order (most recent first).
 */
export const mergeAgents = <T extends ChatSummary>(lists: T[]): T[] => {
  const byId = new Map<string, T>();
  for (const s of lists) byId.set(s.sessionId, s);
  return [...byId.values()]
    .filter(isAgent)
    .map((s, i) => ({ s, i }))
    .sort((a, b) => GROUP[a.s.status]! - GROUP[b.s.status]! || a.i - b.i)
    .map(({ s }) => s);
};

/** Across machines: needs-you → working → idle, most recent first within a group. */
const byGroup = (a: ChatSummary, b: ChatSummary): number =>
  GROUP[a.status]! - GROUP[b.status]! || b.lastActivity - a.lastActivity;

export const agents = new AgentsState();
