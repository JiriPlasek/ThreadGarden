import type { AnalyticsChat, AnalyticsRange } from '@threadgarden/protocol';
import { untrack } from 'svelte';
import { RequestError } from '../service/client';
import type { Api } from './api';
import { mergeAnalytics, type AnalyticsSource } from './analytics-merge';
import { machineLabel, type MachineEntry, type MachinesState } from './machines.svelte';

export type MachineAnalyticsChat = AnalyticsChat & { machineId: string; machineName: string };

/** While statistics are still being gathered, the view refreshes this often. */
export const PENDING_REFRESH_MS = 3_000;
/** History changes (a chat indexed again) refresh the shown view after this quiet time. */
export const CHANGE_REFRESH_MS = 1_500;
/** While the sorting into topics waits for something (a limit's reset, a later try). */
export const PAUSED_REFRESH_MS = 30_000;

export const RANGES: { value: AnalyticsRange; label: string }[] = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: 'all', label: 'All time' },
];

/** Read the live link directly. A disconnected machine's local copy has no analytics. */
const sourcesOf = (machines: readonly MachineEntry[]) =>
  machines.map((m) => {
    const name = machineLabel(m);
    const ambiguous = machines.some((other) => m.id !== other.id && machineLabel(other) === name);
    return {
      machineId: m.id,
      machineName: ambiguous ? `${name} (${m.id})` : name,
      local: m.local,
      connected: m.status === 'on',
      api: m.client,
    };
  });

/**
 * The Analytics view's controls and answers from connected machines. While
 * on screen (`watch`) it follows connections, history changes and backfill.
 * A refetch keeps matching answers on screen until the new ones arrive,
 * dimmed (`loading`) only when the user asked for a refresh or changed machines.
 */
export class AnalyticsState {
  range = $state<AnalyticsRange>('30d');
  machineId = $state<string | null>(null);
  projectId = $state<string | null>(null);
  projectMachineId = $state<string | null>(null);
  private answers = $state.raw<AnalyticsSource[]>([]);
  data = $derived(mergeAnalytics(this.answers));
  machineIds = $derived(this.answers.map((s) => s.machineId));
  chats = $derived<MachineAnalyticsChat[]>(
    this.answers.flatMap(({ machineId, machineName, data }) =>
      (data.details?.chats ?? []).map((chat) => ({ ...chat, machineId, machineName })),
    ),
  );
  chatsTruncated = $derived(
    this.answers.some((s) => !s.data.details || s.data.details.chatsTruncated),
  );
  limited = $derived(
    this.answers
      .filter((s) => !s.data.details || s.data.details.truncated)
      .map((s) => s.machineName),
  );
  localUnpriced = $derived(this.answers.find((s) => s.local)?.data.kpis.unpricedModels ?? []);
  loading = $state(false);
  error = $state<string | null>(null);
  /** "Group by topic" or "Turn off" is on its way to the service. */
  switchingTopics = $state(false);
  topicsError = $state<string | null>(null);

  private api: Api | null = null;
  private machines?: MachinesState;
  /** Each model keeps its color slot while the app runs (color follows the model, not its rank). */
  private readonly slots = new Map<string, number>();
  private latest = 0;
  private fetching = false;
  private refreshAfterLoad = false;
  private watchers = 0;
  private stopWatching: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = 0;

  init = (api: Api, machines: MachinesState): void => {
    this.api = api;
    this.machines = machines;
  };

  /** The machines in the user's order. */
  get sources() {
    return sourcesOf(this.machines?.list ?? []);
  }

  setMachine = (machineId: string | null): void => {
    if (this.machineId === machineId) return;
    this.machineId = machineId;
    this.projectMachineId = this.projectId = null;
    void this.load();
  };

  setRange = (range: AnalyticsRange): void => {
    if (range === this.range) return;
    this.range = range;
    void this.load();
  };

  /** One project, or `null` for all of them. */
  setProject = (
    projectId: string | null,
    machineId = this.machineId ?? this.machines?.local?.id,
  ): void => {
    const owner = projectId === null ? null : (machineId ?? null);
    if (projectId === this.projectId && this.projectMachineId === owner) return;
    this.projectId = projectId;
    this.projectMachineId = owner;
    void this.load();
  };

  /**
   * Color slots (0 … `count` - 1) for the models of one chart: a model keeps
   * the slot it had before unless another model of this chart holds it; new
   * models take the free slots in order.
   */
  modelSlots = (models: readonly string[], count: number): number[] => {
    const taken = new Set<number>();
    const out = models.map((m) => {
      const slot = this.slots.get(m);
      if (slot === undefined || slot >= count || taken.has(slot)) return -1;
      taken.add(slot);
      return slot;
    });
    return out.map((slot, i) => {
      if (slot >= 0) return slot;
      let free = 0;
      while (taken.has(free) && free < count - 1) free++;
      taken.add(free);
      this.slots.set(models[i]!, free);
      return free;
    });
  };

  /**
   * The user's switch for sorting this machine's chats into topics, which asks
   * a small model: nothing else here ever turns it on.
   */
  setTopics = async (enabled: boolean): Promise<void> => {
    if (!this.api || this.switchingTopics || !this.data?.byTopic) return;
    this.switchingTopics = true;
    this.topicsError = null;
    try {
      await this.api.request('analytics.setTopics', { enabled });
      await this.load(true);
    } catch {
      this.topicsError = "That didn't work. Try again.";
    } finally {
      this.switchingTopics = false;
    }
  };

  /**
   * Asks each service for the current controls. An answer overtaken by a newer
   * request is dropped. `quiet`: a refresh of what is shown, so nothing dims.
   */
  load = async (quiet = false): Promise<void> => {
    if (!this.api) return;
    const seq = ++this.latest;
    this.fetching = true;
    this.refreshAfterLoad = false;
    this.clearTimer();
    const connected = this.sources.filter((s) => s.connected);
    if (this.machineId && !connected.some((s) => s.machineId === this.machineId))
      this.machineId = null;
    if (this.projectMachineId && !connected.some((s) => s.machineId === this.projectMachineId))
      this.projectMachineId = this.projectId = null;
    const owner = this.projectMachineId ?? this.machineId;
    const sources = connected.filter((s) => !owner || s.machineId === owner);
    const params = {
      range: this.range,
      detailed: true,
      ...(this.projectId === null ? {} : { projectId: this.projectId }),
    };
    if (!quiet) {
      this.loading = true;
      this.error = null;
      // Do not leave another project's clickable chat rows or totals under the new filters.
      this.answers = this.answers.filter(
        (a) =>
          a.data.range === params.range &&
          a.data.projectId === params.projectId &&
          sources.some((s) => s.machineId === a.machineId),
      );
    }
    const failures: string[] = [];
    let outdated = false;
    const answers: AnalyticsSource[] = [];
    await Promise.all(
      sources.map(async ({ machineId, machineName, local, api }) => {
        try {
          const data = await api.request('analytics.get', params);
          if (seq !== this.latest) return;
          const answer = { machineId, machineName, local, data };
          answers.push(answer);
          // A slow relay must not keep the initial view blank.
          if (!this.answers.length) this.answers = [answer];
        } catch (error) {
          failures.push(machineName);
          if (error instanceof RequestError && error.code === 'METHOD_NOT_FOUND') outdated = true;
        }
      }),
    );
    if (seq !== this.latest) return;
    this.fetching = false;
    this.loading = false;
    this.answers = answers.sort(
      (a, b) => Number(b.local) - Number(a.local) || a.machineName.localeCompare(b.machineName),
    );
    this.error = !sources.length
      ? 'No machines connected.'
      : !failures.length
        ? null
        : outdated && sources.length === 1
          ? 'The running Threadgarden service is older than this app and has no analytics. Restart the service to use them.'
          : `Could not load analytics from ${failures.join(', ')}.`;
    if (this.watchers === 0) return;
    const data = this.data;
    const byTopic = data?.byTopic;
    if (this.refreshAfterLoad) this.schedule(CHANGE_REFRESH_MS);
    else if (data?.pending || byTopic?.working) this.schedule(PENDING_REFRESH_MS);
    else if (
      failures.length ||
      (byTopic?.enabled && (byTopic.paused || byTopic.sorted < byTopic.total))
    )
      this.schedule(PAUSED_REFRESH_MS);
  };

  /**
   * The view is on screen: load now, and again when the history changes or
   * the backfill is still running. Returns the function that stops it.
   */
  watch = (): (() => void) => {
    this.watchers++;
    if (this.watchers === 1 && this.api) {
      this.stopWatching = $effect.root(() => {
        $effect(() => {
          // Whatever the user's order: moving a machine is no reason to ask them all again.
          const sources = sourcesOf(this.machines?.usual ?? []).filter((s) => s.connected);
          return untrack(() => {
            const offs = sources.flatMap(({ api, machineId }) => {
              const changed = () => {
                const owner = this.projectMachineId ?? this.machineId;
                if (owner && owner !== machineId) return;
                // During continuous indexing, never overtake a slow relay
                // with a refresh before it has a chance to answer.
                if (this.fetching) this.refreshAfterLoad = true;
                else this.schedule(CHANGE_REFRESH_MS);
              };
              return [
                api.on('sessions.changed', changed),
                api.on('projects.changed', changed),
                api.onReconnect(() => this.load()),
              ];
            });
            void this.load();
            return () => {
              this.latest++;
              this.clearTimer();
              offs.forEach((off) => off());
            };
          });
        });
      });
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.watchers--;
      if (this.watchers > 0) return;
      this.stopWatching?.();
      this.stopWatching = null;
      this.clearTimer();
    };
  };

  /** Refreshes in `ms`, or sooner when that is already due. */
  private schedule(ms: number): void {
    const at = Date.now() + ms;
    if (this.timer !== null && this.timerAt <= at) return;
    this.clearTimer();
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.load(true);
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

export const analytics = new AnalyticsState();
