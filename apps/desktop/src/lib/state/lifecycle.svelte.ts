import {
  isPhone,
  quitApp,
  serviceConnection,
  stopService,
  type ServiceConnection,
} from '../native';
import type { ServiceClient } from '../service/client';
import type { AgentsState } from './agents.svelte';
import type { Api } from './api';
import type { ConnectionState } from './connection.svelte';
import type { MachineChat } from './merged-list.svelte';

/** The confirmations of spec §4.2: Stop all work, Quit Threadgarden completely, Restart service. */
export type ServiceAction = 'stopAll' | 'quitAll' | 'restart';

/** "A and B", "A, B and C". */
export const andList = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/**
 * The "Stop all work" confirmation's text: it stops every connected machine's
 * work, named when there is more than one (`machines`: the names of those on).
 */
export const stopAllDescription = (machines: readonly string[]): string =>
  `Every chat running in Threadgarden${machines.length > 1 ? ` on ${andList(machines)}` : ''} is interrupted and closed, with its /loop, background agents and processes. Sessions running in a terminal are not affected, and any chat can be resumed later.`;

/** Points the client at a freshly found service and loads what the UI needs. */
export type Reconnect = (conn: ServiceConnection) => Promise<void>;

/** Tries in a row to bring back a service that stopped unasked, before the banner offers Retry. */
export const RESTART_ATTEMPTS = 3;

/** How long the client must stay open for its service's next stop to start a fresh count of tries. */
export const RESTART_STABLE_MS = 30_000;

/** What `serviceConnection()` rejected with: Tauri hands over the shell's text. */
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The app and service lifecycle (spec §4.2) behind confirmations: stopping
 * all work, quitting Threadgarden completely (service included), and restarting an
 * older or incompatible service (ruling R18). `dialog` is the open confirmation.
 * On the desktop it also brings back This PC's service when it stops unasked.
 */
export class LifecycleState {
  dialog = $state<ServiceAction | null>(null);
  /** The service stopped unasked; the shell is finding or starting it again. */
  restarting = $state(false);
  /** Why it could not be brought back after `RESTART_ATTEMPTS` tries (the banner offers Retry). */
  restartFailure = $state<string | null>(null);

  private api: Api | null = null;
  private agents: AgentsState | null = null;
  private connection: ConnectionState | null = null;
  private reconnect: Reconnect = async () => {};
  /** A stop the user asked for (an update, Quit completely, Restart service) is not undone. */
  private stopping = false;
  /** Tries since the service last stayed up `RESTART_STABLE_MS`. */
  private attempts = 0;
  /** When the client last opened; cleared by the first try after it dropped. */
  private openedAt: number | null = null;

  init = (
    client: Api & Pick<ServiceClient, 'onDown'>,
    agents: AgentsState,
    connection: ConnectionState,
    reconnect: Reconnect,
  ): void => {
    this.api = client;
    this.agents = agents;
    this.connection = connection;
    this.reconnect = reconnect;
    client.onOpen(() => {
      this.openedAt = Date.now();
      this.restartFailure = null;
    });
    // The phone's core is part of the app: there's no service to start.
    if (!isPhone) client.onDown(() => void this.recover());
  };

  /**
   * The socket to This PC's service dropped, or a retry failed: the shell finds
   * the service or starts a new one (as after "Restart service"), and the client
   * moves to it. Only after a drop: the first connect has its own error and
   * Retry. One try at a time; after `RESTART_ATTEMPTS` whose service never stayed
   * up `RESTART_STABLE_MS` (it may die right after it starts), it stops and
   * leaves `restartFailure` for the banner.
   */
  recover = async (): Promise<void> => {
    if (this.stopping || this.restarting || this.restartFailure !== null) return;
    if (this.connection?.status !== 'reconnecting') return;
    if (this.openedAt !== null && Date.now() - this.openedAt >= RESTART_STABLE_MS) {
      this.attempts = 0;
    }
    this.openedAt = null;
    if (this.attempts >= RESTART_ATTEMPTS) {
      this.restartFailure = 'It stopped again right after it started.';
      return;
    }
    this.attempts++;
    this.restarting = true;
    try {
      const conn = await serviceConnection();
      // A stop asked for meanwhile, or the client back on its own (a busy
      // service answered again): moving it would drop a working socket.
      if (this.stopping || this.connection?.status !== 'reconnecting') return;
      // Not awaited: a service that dies before the socket opens never settles
      // it, and the socket's failure brings the next try here instead.
      void this.reconnect(conn).catch(() => {});
    } catch (err) {
      const text = errorText(err);
      if (text === 'service-version-mismatch') this.connection?.markIncompatible();
      else if (this.attempts >= RESTART_ATTEMPTS) this.restartFailure = text;
    } finally {
      this.restarting = false;
    }
  };

  /** The banner's Retry, after the service could not be brought back. */
  retryRestart = (): void => {
    this.attempts = 0;
    this.restartFailure = null;
    void this.recover();
  };

  /**
   * This PC's own live chats: what quitting completely stops (terminal
   * sessions and other machines are not affected).
   */
  get running(): MachineChat[] {
    return this.agents?.local.filter((a) => a.live && !a.external) ?? [];
  }

  /**
   * Those a restart of the service stops for good: a chat that only waits for
   * its loop comes back by itself, and the loop goes on.
   */
  get stoppedByRestart(): MachineChat[] {
    return this.running.filter(
      (c) => !(c.loop && c.status === 'idle' && (c.runningTasks ?? 0) === 0),
    );
  }

  /** Every connected machine's own live chats: what "Stop all work" stops. */
  get runningEverywhere(): MachineChat[] {
    return this.agents?.items.filter((a) => a.live && !a.external) ?? [];
  }

  /** True when the service can answer requests (not down, not another protocol). */
  private get reachable(): boolean {
    return this.connection?.status === 'open' && this.api?.status === 'open';
  }

  stopAll = async (): Promise<void> => {
    await this.agents?.stopAll();
  };

  /**
   * Before an update: stops all work on This PC and its service, and waits
   * until the process has exited (the installer replaces its runtime). Asked
   * over the socket when it can be; the shell then waits for the pid.
   */
  stopLocalService = async (): Promise<void> => {
    this.stopping = true;
    if (this.reachable) await this.api!.request('service.shutdown', { stopAll: true });
    await stopService();
  };

  /** After a failed update: starts (or finds) This PC's service again and reconnects to it. */
  startLocalService = async (): Promise<void> => {
    this.stopping = false;
    this.attempts = 0;
    this.restartFailure = null;
    await this.reconnect(await serviceConnection());
  };

  /**
   * Stops all work, then the service, then exits the app. `quit` also ends what a
   * restart would bring back: chats waiting to continue after a usage limit.
   */
  quitCompletely = async (): Promise<void> => {
    this.stopping = true;
    try {
      if (this.reachable) {
        await this.api!.request('service.shutdown', { stopAll: true, quit: true });
      } else await stopService({ quit: true });
      await quitApp();
    } catch (err) {
      // The app stays open: a service that stops from now on is brought back.
      this.stopping = false;
      throw err;
    }
  };

  /**
   * "Restart service": the service stops all its work and exits (asked over the
   * socket when it speaks our protocol, by the shell otherwise, which also waits
   * for the process to end), then the shell finds or starts the app's own
   * version and the client reconnects to it.
   */
  restartService = async (): Promise<void> => {
    this.stopping = true;
    this.attempts = 0;
    this.restartFailure = null;
    try {
      if (this.reachable) await this.api!.request('service.shutdown', { stopAll: true });
      await stopService();
      const conn = await serviceConnection();
      // From here a stop is unasked again: a fresh service that dies before
      // the socket opens is brought back, which also settles this reconnect.
      this.stopping = false;
      await this.reconnect(conn);
    } finally {
      this.stopping = false;
    }
  };
}

export const lifecycle = new LifecycleState();
