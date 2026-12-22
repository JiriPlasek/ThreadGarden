import {
  PROTOCOL_VERSION,
  RELAY_CLOSE,
  type ChatStatus,
  type ChatSummary,
  type MachineInfo,
  type PairedMachine,
  type Project,
} from '@threadgarden/protocol';
import { expect, vi } from 'vitest';
import { gitStatuses, wireGit } from '../../src/lib/git/git-status.svelte';
import { ServiceClient } from '../../src/lib/service/client';
import { AgentsState } from '../../src/lib/state/agents.svelte';
import { AnalyticsState } from '../../src/lib/state/analytics.svelte';
import { AwayState } from '../../src/lib/state/away.svelte';
import { BottomBarState } from '../../src/lib/state/bottom-bar.svelte';
import { BucketsState } from '../../src/lib/state/buckets.svelte';
import { ChatsState } from '../../src/lib/state/chats.svelte';
import { ClaudeAccounts } from '../../src/lib/state/claude-accounts.svelte';
import { ConnectionState } from '../../src/lib/state/connection.svelte';
import { InteractionState } from '../../src/lib/state/interaction.svelte';
import { LifecycleState } from '../../src/lib/state/lifecycle.svelte';
import { APP_CONTEXT, type AppState } from '../../src/lib/state/context';
import { MachineUpdatesState } from '../../src/lib/state/machine-updates.svelte';
import { MachinePings } from '../../src/lib/state/machine-pings.svelte';
import { MachineHistoryState } from '../../src/lib/state/machine-history.svelte';
import { MachineStatsState } from '../../src/lib/state/machine-stats.svelte';
import { ORDER_KEY } from '../../src/lib/state/machine-order.svelte';
import { machineNameOf, MachinesState } from '../../src/lib/state/machines.svelte';
import { PlacesState } from '../../src/lib/state/places.svelte';
import { PowerState } from '../../src/lib/state/power.svelte';
import { ProcessesState } from '../../src/lib/state/processes.svelte';
import { machineIdOf } from '../../src/lib/state/refs';
import { ScheduledState } from '../../src/lib/state/scheduled.svelte';
import { createScope, makeScope, Scopes, wireScope } from '../../src/lib/state/scope';
import { SessionsState } from '../../src/lib/state/sessions.svelte';
import { SettingsState } from '../../src/lib/state/settings.svelte';
import { SpendState } from '../../src/lib/state/spend.svelte';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { UpdatesState } from '../../src/lib/state/updates.svelte';
import { UsageAccounts } from '../../src/lib/state/usage-accounts.svelte';
import { UsageStore } from '../../src/lib/state/usage.svelte';
import { YourTurnState } from '../../src/lib/state/your-turn.svelte';
import { WorkspacesState, wireWorkspaces } from '../../src/lib/state/workspaces.svelte';
import { FakeServer, routedImpl } from '../service/fake-ws';

/** This PC's machine id, as the harness's local fake service says in `hello`. */
export const LOCAL = 'this-pc-id';
/** The paired machine ("Ubuntu PC") of `setupTwoMachines`. */
export const M1 = 'machine-1';

/** The tab key of `sessionId` on This PC. */
export const here = (sessionId: string): string => `${LOCAL}/${sessionId}`;

export const summary = (
  sessionId: string,
  over: Partial<ChatSummary> & { status?: ChatStatus } = {},
): ChatSummary => ({
  sessionId,
  title: `Chat ${sessionId}`,
  projectId: 'p1',
  cwd: '/work/alpha',
  status: 'history',
  preview: `preview of ${sessionId}`,
  lastActivity: Date.now() - 60_000,
  pinned: false,
  live: false,
  external: null,
  unread: false,
  bucket: 'active',
  backFromHold: false,
  ...over,
});

export const project = (projectId: string, displayName: string, over: Partial<Project> = {}) => ({
  projectId,
  path: `/work/${displayName}`,
  displayName,
  pinned: false,
  hidden: false,
  lastActivity: Date.now(),
  counts: { needsYou: 0, running: 0 },
  ...over,
});

/** `capabilities`: what its `hello` advertises (`['remote', 'power']` for a machine with power control). */
export const machineInfo = (
  id: string,
  name: string,
  capabilities: string[] = ['remote'],
): MachineInfo => ({
  id,
  name,
  platform: 'linux',
  headless: id !== LOCAL,
  home: '/home/u',
  capabilities,
});

/** Makes a fake service of the harness list `caps` too in its `hello` (call it in `configure`). */
export const advertise = (server: FakeServer, ...caps: string[]): void => {
  const hello = server.handlers.hello!;
  server.handlers.hello = (p) => {
    const h = hello(p) as { machine: MachineInfo };
    return { ...h, machine: { ...h.machine, capabilities: [...h.machine.capabilities, ...caps] } };
  };
};

export const pairedMachine = (id: string, name: string): PairedMachine => ({
  id,
  name,
  address: '192.168.1.5',
  port: 47380,
  fingerprint: 'aa',
  addedAt: 1,
  unlocked: false,
});

/** The local service keeps this order of the machines (for the harness's `configure`). */
export const ordered =
  (...ids: string[]) =>
  (server: FakeServer): void => {
    const get = server.handlers['uiState.get']!;
    server.handlers['uiState.get'] = (p) =>
      (p as { key: string }).key === ORDER_KEY ? { value: ids } : get(p);
  };

/** What every fake service of the harness answers (a test's `configure` adds to it). */
const serve = (server: FakeServer, machine: MachineInfo): void => {
  Object.assign(server.handlers, {
    hello: () => ({ serviceVersion: '0.1.0', protocolVersion: PROTOCOL_VERSION, machine }),
    'places.counts': () => ({
      needsYou: 0,
      running: 0,
      all: 0,
      active: 0,
      onHold: 0,
      archived: 0,
    }),
    'projects.list': () => [],
    'sessions.list': () => ({ items: [] }),
    'uiState.get': () => ({ value: null }),
    'uiState.set': () => ({}),
    'system.status': () => ({
      claude: { found: true, path: '/usr/bin/claude', version: '2.1.314' },
      externalAvailable: true,
      indexing: { done: 0, total: 0 },
    }),
    'drafts.get': () => ({ text: '' }),
    'drafts.set': () => ({}),
    'chat.open': (p: unknown) => ({
      summary: summary((p as { sessionId: string }).sessionId),
      header: {},
      items: [],
      hasMore: false,
      seq: 1,
    }),
    'machines.list': () => [],
    'machines.unlock': () => ({}),
    'machines.remove': () => ({ revoked: true }),
    'power.list': () => [],
    // This device keeps no copy of a machine, and nothing waits for one.
    'copies.get': () => null,
    'copies.chat': () => null,
    'away.list': () => ({ items: [], states: [] }),
  });
};

/** Device tokens (or power switch passwords) in memory instead of the OS keychain. */
const memoryTokens = (stored: Record<string, string>) => {
  const store = new Map(Object.entries(stored));
  return {
    get: async (id: string): Promise<string | null> => store.get(id) ?? null,
    set: async (id: string, token: string): Promise<void> => void store.set(id, token),
    clear: async (id: string): Promise<void> => void store.delete(id),
  };
};

/**
 * Fresh state modules wired to `client` the way `app.ts` wires the singletons:
 * This PC's scope is made of the app's own stores; every paired machine gets a
 * scope of its own, on a relay client built with `impl`.
 */
const wire = (
  client: ServiceClient,
  impl: typeof WebSocket,
  tokens: Record<string, string>,
  passwords: ReturnType<typeof memoryTokens> = memoryTokens({}),
  dropGraceMs = 0,
): AppState => {
  const tabs = new TabsState();
  const settings = new SettingsState();
  const local = makeScope(() => machineIdOf(client.hello), client, tabs, {
    places: new PlacesState(),
    sessions: new SessionsState(),
    chats: new ChatsState(),
    buckets: new BucketsState(),
    scheduled: new ScheduledState(),
    processes: new ProcessesState(),
    interaction: new InteractionState(),
    // Started like the app's; a test that needs another debounce re-inits it (init stops it first).
    yourTurn: new YourTurnState(),
    usage: new UsageStore(),
  });
  const scopes = new Scopes(local);
  const machines = new MachinesState();
  const app: AppState = {
    connection: new ConnectionState(),
    places: local.places,
    sessions: local.sessions,
    tabs,
    chats: local.chats,
    settings,
    agents: new AgentsState(),
    interaction: local.interaction,
    lifecycle: new LifecycleState(),
    buckets: local.buckets,
    usage: local.usage,
    usageAccounts: new UsageAccounts(scopes, (id) => machineNameOf(machines, id)),
    scheduled: local.scheduled,
    analytics: new AnalyticsState(),
    updates: new UpdatesState(),
    machines,
    machineUpdates: new MachineUpdatesState(),
    machineStats: new MachineStatsState(),
    machineHistory: new MachineHistoryState(),
    bottomBar: new BottomBarState(),
    pings: new MachinePings(),
    spend: new SpendState(),
    claudeAccounts: new ClaudeAccounts(machines),
    power: new PowerState(),
    away: new AwayState(),
    workspaces: new WorkspacesState(),
    scopes,
  };
  const chatOptions = { schedule: (cb: () => void) => cb() };
  // The same order as `app.ts`'s `wire()`.
  app.connection.init(client);
  wireScope(local, { tabs, agents: app.agents, chats: chatOptions, scopes });
  app.tabs.init(client, { localMachineId: () => local.machineId });
  app.settings.init(client);
  wireWorkspaces(app.workspaces, { local: client, tabs, scopes, machines, settings });
  // The app's git status stores (a module's): an earlier test's chats are dropped first.
  gitStatuses.keep([]);
  wireGit(gitStatuses, { scopes, machines, tabs });
  app.agents.init(client, { machineId: () => local.machineId });
  // "Restart service" reconnects to whatever the (fake) service connection reports.
  app.lifecycle.init(client, app.agents, app.connection, async (conn) => {
    app.connection.setVersions(conn);
    await client.connect(`ws://fake:${conn.port}`, conn.token);
  });
  app.usage.init(client);
  app.analytics.init(client, machines);
  app.places.follow(scopes);
  app.agents.follow(scopes);
  scopes.follow(app.machines, tabs, (m) =>
    createScope(m.id, m.client, {
      tabs,
      agents: app.agents,
      chats: chatOptions,
      copies: {
        local: client,
        name: () => machineNameOf(machines, m.id),
        hello: () => machines.get(m.id)?.info ?? null,
        away: app.away,
      },
    }),
  );
  app.away.init(client);
  app.power.init(client, app.machines, { passwords });
  app.machineHistory.init(machines, app.machineStats);
  app.machineStats.init(machines, client);
  app.bottomBar.init(client);
  app.pings.init(machines);
  app.spend.init(machines, client);
  app.machines.init(client, client, {
    relayUrl: (id) => `ws://fake:1/relay?machine=${id}`,
    localToken: () => 't',
    tokens: memoryTokens(tokens),
    // A dropped machine is away at once, unless a test asks for the app's grace.
    makeClient: (o) => new ServiceClient({ ...o, dropGraceMs, WebSocketImpl: impl }),
  });
  return app;
};

/** A connected fake service plus a fresh, wired set of state modules. */
export const setup = async (configure?: (server: FakeServer) => void) => {
  const server = new FakeServer();
  serve(server, machineInfo(LOCAL, 'my-host'));
  configure?.(server);
  const client = new ServiceClient({ WebSocketImpl: server.Impl });
  await client.connect('ws://fake:1', 't');
  const app = wire(client, server.Impl, {});
  // The bar draws nothing before.
  await app.bottomBar.restore();
  await app.machines.order.restore();
  const context = new Map<unknown, unknown>([[APP_CONTEXT, app]]);
  return { server, client, app, context };
};

/**
 * `setup` plus a paired machine `M1` ("Ubuntu PC") whose fake service sits
 * behind the local relay (its device token is in the fake keychain);
 * resolves once M1 is on unless `waitForOn` is false.
 */
export const setupTwoMachines = async (
  o: {
    configure?: (server: FakeServer) => void;
    configureRemote?: (server: FakeServer) => void;
    /** Resolve once M1 is on (default); false: as soon as the app is wired. */
    waitForOn?: boolean;
    /**
     * M1's state once it was on (default `on`): the others close its relay
     * with the code the local service uses for them.
     */
    m1Status?: 'on' | 'mismatch' | 'refused' | 'locked';
    /** What M1's `hello` advertises (default `['remote']`; `['remote', 'power']` for power control). */
    m1Capabilities?: string[];
    /** What M1's `hello` says it runs on (`wsl`: a worker in WSL on a Windows PC); default nothing. */
    m1Host?: 'wsl';
    /** Power switch passwords in the fake keychain, by machine id. */
    powerPasswords?: Record<string, string>;
    /** More paired machines after M1, each with a fake service of its own (in `others`). */
    more?: { id: string; name: string; capabilities?: string[] }[];
    /** How long a dropped link still counts as on (default 0: away at once; the app uses `LINK_DROP_GRACE_MS`). */
    dropGraceMs?: number;
  } = {},
) => {
  const server = new FakeServer();
  const remote = new FakeServer();
  serve(server, machineInfo(LOCAL, 'my-host'));
  serve(remote, {
    ...machineInfo(M1, 'ubuntu-pc', o.m1Capabilities),
    ...(o.m1Host ? { host: o.m1Host } : {}),
  });
  const more = o.more ?? [];
  const others: Record<string, FakeServer> = {};
  for (const m of more) {
    others[m.id] = new FakeServer();
    serve(others[m.id]!, machineInfo(m.id, m.name.toLowerCase(), m.capabilities));
  }
  server.handlers['machines.list'] = () => [
    pairedMachine(M1, 'Ubuntu PC'),
    ...more.map((m) => pairedMachine(m.id, m.name)),
  ];
  o.configure?.(server);
  o.configureRemote?.(remote);
  const impl = routedImpl((url) => {
    const id = /\/relay\?machine=([^&]+)/.exec(url)?.[1];
    if (id === undefined) return server;
    return others[decodeURIComponent(id)] ?? remote;
  });
  const client = new ServiceClient({ WebSocketImpl: impl });
  await client.connect('ws://fake:1', 't');
  // The fake keychain's power switch passwords (a test can read what is stored).
  const passwords = memoryTokens(o.powerPasswords ?? {});
  const tokens = Object.fromEntries(
    [M1, ...more.map((m) => m.id)].map((id) => [id, 'device-token']),
  );
  const app = wire(client, impl, tokens, passwords, o.dropGraceMs);
  await app.bottomBar.restore();
  await app.machines.order.restore();
  if (o.waitForOn !== false)
    await vi.waitFor(() => expect(app.machines.get(M1)?.status).toBe('on'));
  const status = o.m1Status ?? 'on';
  if (status !== 'on') {
    // Locked for good: a 4404 is tried once more with the token handed over again.
    if (status === 'locked') remote.refuseWith = RELAY_CLOSE.locked;
    remote.drop(RELAY_CLOSE[status]);
    await vi.waitFor(() => expect(app.machines.get(M1)?.status).toBe(status));
  }
  const context = new Map<unknown, unknown>([[APP_CONTEXT, app]]);
  return { server, remote, others, client, app, context, passwords };
};
