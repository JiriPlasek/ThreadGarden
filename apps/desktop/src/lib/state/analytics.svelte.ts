import type { Analytics, AnalyticsRange } from '@threadgarden/protocol';
import { RequestError } from '../service/client';
import type { Api } from './api';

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

/**
 * v1.3 analytics (design §4): the Analytics view's controls (range, one
 * project or all) and the service's answer for them. While the view is on
 * screen (`watch`) it follows history changes and the statistics backfill;
 * a refetch keeps the previous answer on screen until the new one arrives,
 * dimmed (`loading`) only when the user asked for other numbers.
 */
export class AnalyticsState {
  range = $state<AnalyticsRange>('30d');
  projectId = $state<string | null>(null);
  data = $state.raw<Analytics | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);
  /** "Group by topic" or "Turn off" is on its way to the service. */
  switchingTopics = $state(false);
  topicsError = $state<string | null>(null);

  private api: Api | null = null;
  /** Each model keeps its color slot while the app runs (color follows the model, not its rank). */
  private readonly slots = new Map<string, number>();
  private latest = 0;
  private watchers = 0;
  private stopWatching: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = 0;

  init = (api: Api): void => {
    this.api = api;
  };

  setRange = (range: AnalyticsRange): void => {
    if (range === this.range) return;
    this.range = range;
    void this.load();
  };

  /** One project, or `null` for all of them. */
  setProject = (projectId: string | null): void => {
    if (projectId === this.projectId) return;
    this.projectId = projectId;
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
    if (!this.api || this.switchingTopics) return;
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
   * Asks the service for the current controls; an answer overtaken by a newer
   * request is dropped. `quiet`: a refresh of what is shown, so nothing dims.
   */
  load = async (quiet = false): Promise<void> => {
    const api = this.api;
    if (!api) return;
    const seq = ++this.latest;
    if (!quiet) this.loading = true;
    this.clearTimer();
    try {
      const data = await api.request('analytics.get', {
        range: this.range,
        ...(this.projectId === null ? {} : { projectId: this.projectId }),
      });
      if (seq !== this.latest) return;
      this.data = data;
      this.error = null;
      if (this.watchers === 0) return;
      const { byTopic } = data;
      if (data.pending > 0 || byTopic?.working) this.schedule(PENDING_REFRESH_MS);
      else if (byTopic?.enabled && (byTopic.paused || byTopic.sorted < byTopic.total))
        this.schedule(PAUSED_REFRESH_MS);
    } catch (err) {
      if (seq !== this.latest) return;
      this.error =
        err instanceof RequestError && err.code === 'METHOD_NOT_FOUND'
          ? 'The running Threadgarden service is older than this app and has no analytics. Restart the service to use them.'
          : 'Could not load the analytics. They will load again when the service is back.';
    } finally {
      if (seq === this.latest) this.loading = false;
    }
  };

  /**
   * The view is on screen: load now, and again when the history changes or
   * the backfill is still running. Returns the function that stops it.
   */
  watch = (): (() => void) => {
    this.watchers++;
    if (this.watchers === 1 && this.api) {
      const api = this.api;
      const offs = [
        api.on('sessions.changed', () => this.schedule(CHANGE_REFRESH_MS)),
        api.onReconnect(() => this.load()),
      ];
      this.stopWatching = () => offs.forEach((off) => off());
    }
    void this.load();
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
