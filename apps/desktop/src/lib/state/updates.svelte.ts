/**
 * Self-update (releases spec §6): checks GitHub Releases shortly after start
 * and every 6 hours, shows what it found, and installs on the owner's OK:
 * download and verify first, then stop the local service (the installer
 * replaces its runtime), install, relaunch. A failure before the service stops
 * changes nothing.
 */
import { processesStopText } from './processes.svelte';
import type { Api } from './api';
import type { InstallKind, UpdateHandle, Updater } from '../native';

export const FIRST_CHECK_DELAY_MS = 10_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
export const RELEASES_URL = 'https://github.com/JiriPlasek/ThreadGarden/releases';

/** `uiState` key: the version whose notice was dismissed. */
const DISMISSED_KEY = 'updates.dismissed';

const UNREACHABLE = "Couldn't reach GitHub. Try again later.";
const NOT_DOWNLOADED = "The update couldn't be downloaded or verified. Nothing was changed.";
const NOT_INSTALLED = "The update couldn't be installed. Threadgarden is unchanged.";

export type UpdatePhase =
  'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'unsupported';

export type UpdatesDeps = {
  api: Pick<Api, 'request'>;
  updater: Updater;
  appVersion: string;
  /** Stops This PC's service (and its work) and waits for it to exit, so the installer can replace it. */
  stopLocalService(): Promise<void>;
  /** Starts (or finds) This PC's service again and reconnects, after a failed install. */
  restoreLocalService(): Promise<void>;
  /** Unsaved files: asks before the app restarts (true at once when there are none). */
  confirmQuit?: () => true | Promise<boolean>;
  now?: () => number;
};

export class UpdatesState {
  phase = $state<UpdatePhase>('idle');
  current = $state('');
  available = $state<{ version: string; notes: string | null } | null>(null);
  lastCheck = $state<number | null>(null);
  lastError = $state<string | null>(null);
  /** Download progress, 0–100, while downloading. */
  progress = $state<number | null>(null);
  kind = $state<InstallKind>('unsupported');
  private dismissedVersion = $state<string | null>(null);

  private deps: UpdatesDeps | null = null;
  private handle: UpdateHandle | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** Whether the dismissed version was read from the local service (it may not answer yet). */
  private dismissalLoaded = false;

  /** The notice is hidden for this version. */
  get dismissed(): boolean {
    return this.available !== null && this.available.version === this.dismissedVersion;
  }

  /** deb and rpm installs, and the browser UI, cannot replace themselves. */
  get canSelfUpdate(): boolean {
    return this.kind !== 'linux-package' && this.kind !== 'unsupported';
  }

  init = (deps: UpdatesDeps): void => {
    this.deps = deps;
    this.disposed = false;
    this.current = deps.appVersion;
    void this.start();
  };

  private start = async (): Promise<void> => {
    const deps = this.deps!;
    this.kind = await deps.updater.installKind().catch((): InstallKind => 'unsupported');
    if (this.kind === 'unsupported') {
      this.phase = 'unsupported';
      return;
    }
    await this.loadDismissal();
    this.schedule(FIRST_CHECK_DELAY_MS);
  };

  /** Reads the dismissed version once This PC's service answers; tried again at each check until then. */
  private loadDismissal = async (): Promise<void> => {
    if (this.dismissalLoaded || !this.deps) return;
    try {
      const { value } = await this.deps.api.request('uiState.get', { key: DISMISSED_KEY });
      if (typeof value === 'string') this.dismissedVersion = value;
      this.dismissalLoaded = true;
    } catch {
      // Not connected yet.
    }
  };

  private schedule = (ms: number): void => {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check().finally(() => this.schedule(CHECK_INTERVAL_MS));
    }, ms);
  };

  /** Asks GitHub for a newer release. Only a manual check reports that GitHub was unreachable. */
  check = async (opts: { manual?: boolean } = {}): Promise<void> => {
    const deps = this.deps;
    if (!deps || this.phase === 'unsupported') return;
    if (this.phase === 'downloading' || this.phase === 'ready' || this.phase === 'installing')
      return;
    // An update already on show stays on show while the check runs.
    if (this.phase !== 'available') this.phase = 'checking';
    if (opts.manual) this.lastError = null;
    await this.loadDismissal();
    try {
      const found = await deps.updater.check();
      this.lastCheck = (deps.now ?? Date.now)();
      // Restart to update was pressed while this check was out: the update being
      // installed stays, and what this check found isn't wanted.
      if (this.busyInstalling) {
        void found?.close().catch(() => {});
        return;
      }
      this.replaceHandle(found);
      this.available = found ? { version: found.version, notes: found.notes } : null;
      this.phase = found ? 'available' : 'idle';
      // Checking by hand brings back a notice that was dismissed.
      if (opts.manual && found && found.version === this.dismissedVersion)
        this.dismissedVersion = null;
    } catch {
      if (this.busyInstalling) return;
      this.phase = this.available ? 'available' : 'idle';
      if (opts.manual) this.lastError = UNREACHABLE;
    }
  };

  /** Hides the notice until a newer version appears. */
  dismiss = (): void => {
    const version = this.available?.version;
    if (!version || !this.deps) return;
    this.dismissedVersion = version;
    this.deps.api.request('uiState.set', { key: DISMISSED_KEY, value: version }).catch(() => {});
  };

  /** Download and verify, then stop the local service, install and relaunch. */
  install = async (): Promise<void> => {
    const deps = this.deps;
    const handle = this.handle;
    if (!deps || !handle || !this.canSelfUpdate) return;
    // The app restarts at the end: unsaved files are asked about first.
    const go = deps.confirmQuit?.() ?? true;
    if (go !== true) {
      if (!(await go)) return;
      // While it asked, the update may have changed or begun installing.
      if (this.handle !== handle || this.busyInstalling) return;
    }
    this.lastError = null;
    this.phase = 'downloading';
    this.progress = 0;
    try {
      await handle.download((done, total) => {
        if (total) this.progress = Math.min(100, Math.round((done / total) * 100));
      });
    } catch {
      this.phase = 'available';
      this.progress = null;
      this.lastError = NOT_DOWNLOADED;
      return;
    }
    this.phase = 'ready';
    try {
      await deps.stopLocalService();
      this.phase = 'installing';
      await handle.install();
    } catch {
      // Nothing was replaced: bring This PC's service back and say so.
      await deps.restoreLocalService().catch(() => {});
      this.phase = 'available';
      this.progress = null;
      this.lastError = NOT_INSTALLED;
      return;
    }
    await deps.updater.relaunch();
  };

  /** An update is downloading, downloaded or installing: its handle is in use. */
  private get busyInstalling(): boolean {
    return this.phase === 'downloading' || this.phase === 'ready' || this.phase === 'installing';
  }

  dispose = (): void => {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.busyInstalling) this.replaceHandle(null);
  };

  /** Each check's update holds a native resource: the one it replaces is closed. */
  private replaceHandle(next: UpdateHandle | null): void {
    const old = this.handle;
    this.handle = next;
    if (old && old !== next) void old.close().catch(() => {});
  }
}

export const updates = new UpdatesState();

/** At most this many chats are named when an update would stop them. */
const NAMED_CHATS = 5;

/**
 * What updating stops on This PC, for its confirmation: up to five chats by
 * title (then "and N more"), then the scheduled messages, then the running
 * processes.
 */
export const updateStops = (
  titles: readonly string[],
  scheduled: number,
  processes = 0,
): string => {
  const parts: string[] = [];
  if (titles.length > 0) {
    const named = titles.slice(0, NAMED_CHATS).join(', ');
    const more = titles.length - NAMED_CHATS;
    parts.push(more > 0 ? `${named} and ${more} more` : named);
  }
  if (scheduled > 0)
    parts.push(`${scheduled} scheduled ${scheduled === 1 ? 'message' : 'messages'}`);
  const lead = `Updating restarts Threadgarden's service on This PC`;
  const sentences =
    parts.length > 0 ? [`${lead}, which stops: ${parts.join(', and ')}.`] : [`${lead}.`];
  const processText = processesStopText(processes);
  if (processText) sentences.push(processText);
  if (parts.length > 0) sentences.push('You can resume them afterwards.');
  sentences.push('Chats on other machines keep running.');
  return sentences.join(' ');
};
