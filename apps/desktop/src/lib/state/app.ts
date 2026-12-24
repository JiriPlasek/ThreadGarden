/**
 * Wires the service client to every state module. The UI calls `startApp` once;
 * tests build their own instances and call `init` with a fake client instead.
 */
import {
  appVersion,
  isPhone,
  serviceConnection,
  setWindowTitle,
  updater,
  type ServiceConnection,
} from '../native';
import { gitStatuses, wireGit } from '../git/git-status.svelte';
import { startAttention } from '../notifications';
import { followWindowTitle } from '../window-title.svelte';
import { agents } from './agents.svelte';
import { analytics } from './analytics.svelte';
import { away } from './away.svelte';
import { bottomBar } from './bottom-bar.svelte';
import { connection } from './connection.svelte';
import { copySync } from './copy-sync.svelte';
import { lifecycle } from './lifecycle.svelte';
import { pings } from './machine-pings.svelte';
import { machineUpdates } from './machine-updates.svelte';
import { machineNameOf, machines, relayUrl } from './machines.svelte';
import { places } from './places.svelte';
import { machineHistory } from './machine-history.svelte';
import { machineStats } from './machine-stats.svelte';
import { power } from './power.svelte';
import { client, createScope, scopes, wireScope } from './scope';
import { settings } from './settings.svelte';
import { spend } from './spend.svelte';
import { tabs } from './tabs.svelte';
import { updates } from './updates.svelte';
import { usage } from './usage.svelte';
import { wireWorkspaces, workspaces } from './workspaces.svelte';

export { client, scopes };

/** This PC's scope: the app's singletons, so a single-machine user runs what always ran. */
const localScope = scopes.local();

/** The local service now (its port and token change when it restarts). */
let current: ServiceConnection | null = null;

let started: Promise<void> | null = null;
let wired = false;
let loaded = false;

/**
 * Idempotent while it succeeds or is in progress: later calls return the same
 * promise. A failed start is forgotten, so "Retry" (or any later call) tries again.
 */
export const startApp = (): Promise<void> =>
  (started ??= run().catch((err: unknown) => {
    started = null;
    throw err;
  }));

/** Registers every state module with the client, once, before the first connection. */
const wire = (): void => {
  if (wired) return;
  wired = true;
  connection.init(client);
  // This PC's places, sessions, chats, buckets, scheduled sends, processes and "Your turn".
  wireScope(localScope, { tabs, agents, scopes });
  tabs.init(client, { localMachineId: () => localScope.machineId });
  settings.init(client);
  // Each chat's own tabs: its files, on the chat's machine.
  wireWorkspaces(workspaces, { local: client, tabs, scopes, machines, settings });
  // Each chat's git status (the Git panel, the Files tree's markers), on the chat's machine.
  wireGit(gitStatuses, { scopes, machines, tabs, window });
  agents.init(client, { machineId: () => localScope.machineId });
  lifecycle.init(client, agents, connection, connectTo);
  usage.init(client);
  // The desktop combines usage on connected machines. Topic sorting stays local.
  if (!isPhone) analytics.init(client, machines);
  // Notifications: a watcher per machine (the scopes below), one tray badge (the sum).
  startAttention({ scopes, machines, settings, tabs, places, power });
  // The window's title names the chat in front (the phone has no window title).
  if (!isPhone) followWindowTitle({ tabs, scopes, set: setWindowTitle });
  // Paired machines: a scope each, on its relay client through the local service.
  // Needs you, Running, the bucket counts and the running agents add up every machine's.
  places.follow(scopes);
  agents.follow(scopes);
  // While a machine is away, its scope reads the copy on the local service.
  // The phone keeps no copies in stage one: a machine's scope reads the machine only.
  scopes.follow(machines, tabs, (m) =>
    createScope(m.id, m.client, {
      tabs,
      agents,
      ...(isPhone
        ? {}
        : {
            copies: {
              local: client,
              name: () => machineNameOf(machines, m.id),
              hello: () => machines.get(m.id)?.info ?? null,
              status: () => machines.get(m.id)?.status,
              away,
            },
          }),
    }),
  );
  if (!isPhone) {
    // The local copy of each paired machine's chats, kept while it is connected.
    copySync.init({ local: client, scopes, machines });
    // The messages written for machines that are away, waiting on this device.
    away.init(client);
  }
  // Power control: before the machines connect, so it sees each one added.
  power.init(client, machines);
  // Updating machines: likewise, so it hears each one open.
  machineUpdates.init({ api: client, machines, power });
  // Each machine's usage reading, likewise.
  machineStats.init(machines, client);
  if (!isPhone) {
    // From the start, so that a machine without a record of its own has what was seen.
    machineHistory.init(machines, machineStats);
    bottomBar.init(client);
    // How far each machine is and what its work cost, asked while the bar shows it.
    pings.init(machines);
    spend.init(machines, client);
  }
  machines.init(client, client, {
    relayUrl: (id) => relayUrl(current?.port ?? 0, id),
    localToken: () => current?.token ?? '',
  });
};

/**
 * Connects (or, after "Restart service", reconnects) the client to `conn`. The
 * first successful connection also loads the persisted settings and layout;
 * later ones resync through the modules' `onOpen` / `onReconnect` hooks.
 */
const connectTo = async (conn: ServiceConnection): Promise<void> => {
  connection.setVersions(conn);
  current = conn;
  await client.connect(`ws://127.0.0.1:${conn.port}`, conn.token);
  if (loaded) return;
  await Promise.all([
    settings.load(),
    settings.restoreColumns(),
    settings.restoreScale(),
    settings.restoreActivity(),
    places.restoreMissingOpen(),
    machines.restoreIcons(),
    machines.restoreCollapsed(),
    machines.restoreMissingOpen(),
    tabs.restore(),
    workspaces.restore(),
    agents.restoreOrder(),
    bottomBar.restore(),
    // The phone keeps the service's order.
    isPhone ? null : machines.order.restore(),
  ]);
  workspaces.keep(tabs.open);
  loaded = true;
};

const run = async (): Promise<void> => {
  // Wired first, so "Restart service" works even when no service could be used.
  wire();
  // Self-update: started before connecting, so a release whose service cannot
  // start can still be replaced by the next one. The phone has no desktop
  // updater (it gets its own notice).
  if (!isPhone) {
    updates.init({
      api: client,
      updater,
      appVersion,
      stopLocalService: lifecycle.stopLocalService,
      restoreLocalService: lifecycle.startLocalService,
      confirmQuit: () => workspaces.confirmQuit('update'),
    });
  }
  await connectTo(await serviceConnection());
};
