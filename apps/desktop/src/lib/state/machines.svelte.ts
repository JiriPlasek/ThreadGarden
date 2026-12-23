import {
  acceptsRemoteProtocol,
  MACHINE_HISTORY_CAPABILITY,
  RELAY_CLOSE,
  UPDATE_CAPABILITY,
  type MachineInfo,
  type PairedMachine,
} from '@threadgarden/protocol';
import { isPhone, machineTokens } from '../native';
import {
  RequestError,
  ServiceClient,
  type ClientOptions,
  type ClientStatus,
} from '../service/client';
import { quietly, type Api } from './api';
import { MachineOrder } from './machine-order.svelte';
import { LOCAL_FALLBACK_ID, THIS_PC } from './refs';

/**
 * A machine's state. `MachineEntry.status` is its link's (never the last
 * three); `MachinesState.shown` refines it with power control into Off,
 * Starting… and Shutting down.
 */
export type MachineStatus =
  | 'connecting'
  | 'on'
  | 'unreachable'
  | 'locked'
  | 'incompatible'
  | 'mismatch'
  | 'refused'
  | 'off'
  | 'starting'
  | 'shuttingDown';

export type MachineEntry = {
  id: string;
  name: string;
  address: string;
  /** Every address, in the order tried (the first is `address`); absent: the service does not say. */
  addresses?: string[];
  port: number;
  local: boolean;
  status: MachineStatus;
  info: MachineInfo | null;
  /** The Threadgarden version it last reported, also while it is off or incompatible (null: never seen). */
  version: string | null;
  /** The last hello said the machine can update itself (`update` capability). */
  canUpdate: boolean;
  /** The last hello said the machine keeps a record of its last 24 hours (`machine-history`). */
  keepsRecord: boolean;
  client: ServiceClient;
};

/** What the desktop remembers of a machine's last hello. */
type SeenVersion = { version: string; canUpdate: boolean; keepsRecord: boolean };

const keepsRecord = (info: MachineInfo | null | undefined): boolean =>
  !!info?.capabilities.includes(MACHINE_HISTORY_CAPABILITY);

/**
 * How long a paired machine whose link dropped still counts as on while it
 * reconnects. On a weak network the link drops and is back within a second;
 * without it each blip would empty its agents, counts and usage, make its
 * chats read-only and take a waiting question's card away, and bring them
 * all back a moment later. A machine still gone after it is unreachable.
 */
export const LINK_DROP_GRACE_MS = 5_000;

export type MachinesOptions = {
  /** The local relay's URL for a machine (`ws://127.0.0.1:<port>/relay?machine=<id>`). */
  relayUrl(machineId: string): string;
  /** The local service's token, which the relay accepts too. */
  localToken(): string;
  tokens?: TokenStore;
  makeClient?: (o: ClientOptions) => ServiceClient;
};

/**
 * Where the device tokens are kept. `heldByCore` (the phone): the core keeps
 * and uses them itself, so a machine is never unlocked from here.
 */
export type TokenStore = Pick<typeof machineTokens, 'get' | 'set' | 'clear'> & {
  heldByCore?: boolean;
};

/** The first wait before a failed `machines.unlock` is tried again; it doubles up to `UNLOCK_RETRY_MAX_MS`. */
export const UNLOCK_RETRY_MIN_MS = 1_000;
export const UNLOCK_RETRY_MAX_MS = 30_000;
/** How many times in a row the keychain may fail to read a token before the machine says Pair again. */
export const KEYCHAIN_TRIES = 3;
/** `machines.unlock` errors a later try can get past (DISCONNECTED waits for the next local open). */
const PASSING_UNLOCK_ERRORS: ReadonlySet<string> = new Set(['DISCONNECTED', 'TIMEOUT', 'INTERNAL']);

/** `uiState` key: the machines whose group in the places column is collapsed (their ids). */
export const COLLAPSED_KEY = 'machines.collapsed';
/** `uiState` key: the paired machines whose "Missing folders" group is expanded (their ids). */
export const MISSING_OPEN_KEY = 'machines.missingOpen';
/** `uiState` key: what each paired machine's last hello said (`SeenVersion`), by machine id. */
export const VERSIONS_KEY = 'machines.versions';

export const ICONS_KEY = 'machines.icons';
/** Default order for This PC and newly paired machines. */
export const MACHINE_ICON_IDS = [
  'monitor',
  'server',
  'laptop',
  'cloud',
  'cpu',
  'database',
  'house',
  'globe',
  'rocket',
  'bot',
  'zap',
  'star',
] as const;
export type MachineIconId = (typeof MACHINE_ICON_IDS)[number];

/** How the UI names a machine: This PC for the local one. */
export const machineLabel = (m: Pick<MachineEntry, 'local' | 'name'>): string =>
  m.local ? THIS_PC : m.name;

/** What a worker in WSL on a Windows PC is shown as (its platform says linux). */
export const WSL_LABEL = 'Windows (WSL)';

/** " · Windows (WSL)" after a machine's name or version when it is a worker in WSL; else nothing. */
export const hostSuffix = (m: Pick<MachineEntry, 'info'>): string =>
  m.info?.host === 'wsl' ? ` · ${WSL_LABEL}` : '';

/** How the UI names the machine `id` (This PC for one it does not know, e.g. before its service answered). */
export const machineNameOf = (machines: Pick<MachinesState, 'get'>, id: string): string => {
  const m = machines.get(id);
  return m ? machineLabel(m) : THIS_PC;
};

/**
 * Whether `localhost` on machine `id` is this device's, so a process's port
 * opens in the browser here: This PC (also one not known yet), or a worker in
 * WSL when This PC is Windows (WSL forwards localhost). A WSL worker on
 * another Windows PC can't be told apart (workers pair through a network
 * address), so its link opens here too.
 */
export const opensLocally = (
  machines: Pick<MachinesState, 'get' | 'local'>,
  id: string,
): boolean => {
  const m = machines.get(id);
  if (!m || m.local) return true;
  return m.info?.host === 'wsl' && machines.local?.info?.platform === 'win32';
};

/**
 * A paired machine this device isn't connected to (away machine spec): its
 * chats are read from the copy and nothing runs there (ruling R10).
 */
export const machineAway = (machines: Pick<MachinesState, 'get'>, id: string): boolean => {
  const m = machines.get(id);
  return !!m && !m.local && m.status !== 'on';
};

/**
 * The names of the machines that are on, in the user's order, e.g. for "Stop
 * all work". The phone's own entry is its core, which runs nothing: never named.
 */
export const onMachineNames = (machines: Pick<MachinesState, 'list'>): string[] =>
  machines.list.filter((m) => m.status === 'on' && !(isPhone && m.local)).map(machineLabel);

/** A machine's relay on the local service (the UI never connects anywhere but loopback). */
export const relayUrl = (localPort: number, machineId: string): string =>
  `ws://127.0.0.1:${localPort}/relay?machine=${encodeURIComponent(machineId)}`;

const fromLocalStatus = (s: ClientStatus): MachineStatus =>
  s === 'open'
    ? 'on'
    : s === 'incompatible'
      ? 'incompatible'
      : s === 'reconnecting' || s === 'closed'
        ? 'unreachable'
        : 'connecting';

/**
 * This PC plus every paired machine, each with its own client: a paired
 * machine's client talks to the local service's relay, which pipes to the
 * machine over pinned TLS. The UI never leaves loopback.
 */
export class MachinesState {
  private paired = $state<MachineEntry[]>([]);
  private localEntry = $state<MachineEntry | null>(null);
  /** Machines whose group in the places column is collapsed (kept in the local `uiState`). */
  collapsed = $state<string[]>([]);
  /**
   * Paired machines whose "Missing folders" group is expanded (kept in the
   * local `uiState`; This PC's keeps its own `places.missingOpen`).
   */
  missingOpen = $state<string[]>([]);

  iconsDisabled = $state(false);
  /**
   * Each machine's icon, chosen or given by default, by machine id. A default is
   * kept once given, so removing a machine or choosing another's icon never
   * moves it.
   */
  private icons = $state.raw<Record<string, MachineIconId>>({});
  /** The stored icons have been read: defaults given from now on are kept. */
  private iconsRestored = false;

  /**
   * Distinct icons for the machines that have none yet, skipping the icons
   * already in use. In the order without the user's own, so This PC gets the
   * monitor wherever it stands.
   */
  private newIcons = $derived.by(() => {
    const used = new Set(Object.values(this.icons));
    const defaults = new Map<string, MachineIconId>();
    for (const m of this.usual) {
      if ((isPhone && m.local) || Object.hasOwn(this.icons, m.id)) continue;
      const icon =
        MACHINE_ICON_IDS.find((id) => !used.has(id)) ??
        MACHINE_ICON_IDS[defaults.size % MACHINE_ICON_IDS.length]!;
      defaults.set(m.id, icon);
      used.add(icon);
    }
    return defaults;
  });

  /** Last seen version of each paired machine (kept in the local `uiState`, so an Off machine still shows it). */
  private versions: Record<string, SeenVersion> = {};

  private localApi!: Api;
  private localClient!: ServiceClient;
  private opts!: MachinesOptions;
  private tokens: TokenStore = machineTokens;
  private makeClient: (o: ClientOptions) => ServiceClient = (o) => new ServiceClient(o);
  private everOn = new Set<string>();
  private pairing = 0;
  private removing = new Set<string>();
  private removals = new Map<string, Promise<boolean>>();
  /** Machines waiting to have their token handed over again: the timer and how many tries failed. */
  private unlockRetries = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout>; tries: number; keychainFails: number }
  >();
  /**
   * Machines whose relay closed 4404 (or 4401) and got their token handed over
   * again since their link was last on: one more such close means Pair again.
   */
  private rehanded = new Set<string>();
  private readonly added = new Set<(m: MachineEntry) => void>();
  private readonly removedCbs = new Set<(id: string) => void>();
  private readonly listedCbs = new Set<() => void>();
  private everListed = $state(false);
  /** Refines a link status with power control (`PowerState.status`); the link status alone until set. */
  private derive = $state.raw<(id: string, link: MachineStatus) => MachineStatus>(
    (_, link) => link,
  );

  /** The order the user gave the machines (never on the phone, which keeps the service's). */
  readonly order = new MachineOrder(() => this.usual.map((m) => m.id));

  /**
   * The machines as they stand without an order: This PC, then the service's. For
   * what follows each of them, and needn't start over when the user moves one.
   */
  get usual(): MachineEntry[] {
    return this.localEntry ? [this.localEntry, ...this.paired] : this.paired;
  }

  /** Every machine, in the user's order: This PC stands wherever they put it (`local`). */
  readonly list: MachineEntry[] = $derived(this.order.sort(this.usual));

  get local(): MachineEntry | null {
    return this.localEntry;
  }

  /**
   * More than one machine: the places column groups projects by machine and
   * cross-machine rows carry a machine chip (one test for both). The phone's
   * own entry is no machine to tell apart: it counts the paired ones only.
   */
  get several(): boolean {
    return (isPhone ? this.paired.length : this.list.length) > 1;
  }

  get = (id: string): MachineEntry | undefined => this.list.find((m) => m.id === id);

  /**
   * What the UI shows machine `m` as: its link status, refined by power
   * control (Off, Starting…, Shutting down). Every heading and list uses this.
   */
  shown = (m: Pick<MachineEntry, 'id' | 'status'>): MachineStatus => this.derive(m.id, m.status);

  /** Sets the derivation `shown` uses (the power state's, once it is wired). */
  deriveWith = (f: (id: string, link: MachineStatus) => MachineStatus): void => {
    this.derive = f;
  };

  init = (localApi: Api, localClient: ServiceClient, opts: MachinesOptions): void => {
    this.localApi = localApi;
    this.localClient = localClient;
    this.opts = opts;
    if (opts.tokens) this.tokens = opts.tokens;
    if (opts.makeClient) this.makeClient = opts.makeClient;
    this.order.init(localApi);
    localClient.onStatus((s) => {
      if (this.localEntry) this.localEntry.status = fromLocalStatus(s);
    });
    localClient.onOpen(() => this.onLocalOpen());
    localApi.on('machines.changed', (list) => this.apply(list, false));
    if (localClient.status === 'open') void this.onLocalOpen();
  };

  onAdded = (cb: (m: MachineEntry) => void): (() => void) => {
    this.added.add(cb);
    return () => this.added.delete(cb);
  };

  onRemoved = (cb: (id: string) => void): (() => void) => {
    this.removedCbs.add(cb);
    return () => this.removedCbs.delete(cb);
  };

  /** True once the local service has listed the paired machines (`list` is complete). */
  get listed(): boolean {
    return this.everListed;
  }

  /** Called after the local service listed the paired machines (on every local open). */
  onListed = (cb: () => void): (() => void) => {
    this.listedCbs.add(cb);
    return () => this.listedCbs.delete(cb);
  };

  pair = async (p: {
    address: string;
    port?: number;
    code: string;
    deviceName: string;
  }): Promise<MachineEntry> => {
    this.pairing++;
    try {
      const { machine, token } = await this.localApi.request('machines.pair', p);
      try {
        await this.tokens.set(machine.id, token);
      } catch (e) {
        // No token in the keychain: the pairing would be unusable, so undo it.
        await this.localApi
          .request('machines.remove', { machineId: machine.id, revoke: true })
          .catch(() => {});
        // A machines.changed event may have created the entry meanwhile.
        this.drop(machine.id);
        throw e;
      }
      const entry = this.ensure(machine);
      this.update(entry, machine);
      this.keepNewIcons();
      // The service already holds the token (pairing unlocks it).
      this.connectEntry(entry.id, token);
      return this.get(machine.id) ?? entry;
    } finally {
      this.pairing--;
    }
  };

  iconFor = (id: string): MachineIconId =>
    Object.hasOwn(this.icons, id) ? this.icons[id]! : (this.newIcons.get(id) ?? 'monitor');

  /**
   * Personal to this device, including icons for machines that are currently
   * offline. Read on every local connect; a choice made while it loads wins.
   */
  restoreIcons = async (): Promise<void> => {
    const before = this.icons;
    const disabledBefore = this.iconsDisabled;
    let value: unknown;
    try {
      ({ value } = await this.localApi.request('uiState.get', { key: ICONS_KEY }));
    } catch {
      // Unread, nothing is kept yet (that could overwrite the stored choices); the next connect tries again.
      return;
    }
    const stored = value && typeof value === 'object' ? value : {};
    const toggled = this.iconsDisabled !== disabledBefore;
    if (!toggled) this.iconsDisabled = 'disabled' in stored && stored.disabled === true;
    const storedIcons =
      'icons' in stored && stored.icons && typeof stored.icons === 'object'
        ? Object.entries(stored.icons).filter(([, icon]) => MACHINE_ICON_IDS.includes(icon))
        : [];
    const now = this.icons;
    const changed = Object.entries(now).filter(([id, icon]) => before[id] !== icon);
    const next: Record<string, MachineIconId> = { ...now, ...Object.fromEntries(storedIcons) };
    Object.assign(next, Object.fromEntries(changed));
    // Forgotten meanwhile (the machine was removed).
    for (const id of Object.keys(before)) if (!Object.hasOwn(now, id)) delete next[id];
    this.icons = next;
    this.iconsRestored = true;
    // A choice made meanwhile was saved without the stored ones: save them together.
    if (!this.keepNewIcons() && (changed.length > 0 || toggled)) this.saveIcons();
  };

  /**
   * Keeps the defaults just given (once the stored icons are read), so they
   * never move; true when it saved.
   */
  private keepNewIcons = (): boolean => {
    if (!this.iconsRestored) return false;
    const given = [...this.newIcons].filter(([id]) => id !== LOCAL_FALLBACK_ID);
    if (given.length === 0) return false;
    this.icons = { ...this.icons, ...Object.fromEntries(given) };
    this.saveIcons();
    return true;
  };

  setIcon = (id: string, icon: MachineIconId): void => {
    this.icons = { ...this.icons, [id]: icon };
    this.saveIcons();
  };

  setIconsDisabled = (disabled: boolean): void => {
    this.iconsDisabled = disabled;
    this.saveIcons();
  };

  private saveIcons = (): void => {
    const value = { disabled: this.iconsDisabled, icons: this.icons };
    quietly(this.localApi.request('uiState.set', { key: ICONS_KEY, value }));
  };

  /** Loads which machine groups are collapsed (none when unknown). */
  restoreCollapsed = async (): Promise<void> => {
    this.collapsed = (await this.loadIds(COLLAPSED_KEY)) ?? this.collapsed;
  };

  setCollapsed = (id: string, collapsed: boolean): void => {
    const next = this.saveIds(COLLAPSED_KEY, this.collapsed, id, collapsed);
    if (next) this.collapsed = next;
  };

  /** Loads which paired machines' "Missing folders" groups are expanded (none when unknown). */
  restoreMissingOpen = async (): Promise<void> => {
    this.missingOpen = (await this.loadIds(MISSING_OPEN_KEY)) ?? this.missingOpen;
  };

  setMissingOpen = (id: string, open: boolean): void => {
    const next = this.saveIds(MISSING_OPEN_KEY, this.missingOpen, id, open);
    if (next) this.missingOpen = next;
  };

  /** A list of machine ids kept in the local `uiState` under `key` (null when unknown). */
  private loadIds = async (key: string): Promise<string[] | null> => {
    try {
      const { value } = await this.localApi.request('uiState.get', { key });
      return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : null;
    } catch {
      return null;
    }
  };

  /** `ids` with `id` in or out, stored under `key`; null when nothing changes. */
  private saveIds = (key: string, ids: string[], id: string, on: boolean): string[] | null => {
    if (ids.includes(id) === on) return null;
    const next = on ? [...ids, id] : ids.filter((x) => x !== id);
    quietly(this.localApi.request('uiState.set', { key, value: next }));
    return next;
  };

  /**
   * A separate, connected client to machine `id` for `update.*`: it accepts any
   * protocol, since an incompatible machine is exactly what needs updating. The
   * caller closes it. Rejects when the connection fails; the entry is untouched.
   */
  openForUpdate = async (id: string): Promise<ServiceClient> => {
    const client = this.makeClient({
      acceptProtocol: () => true,
      machineName: () => machineNameOf(this, id),
      // No retrying: a failed connection is the caller's to report.
      onClose: () => 'stop',
      acceptHello: (hello) => hello.machine?.id === undefined || hello.machine.id === id,
    });
    try {
      await client.connect(this.opts.relayUrl(id), this.opts.localToken());
    } catch (e) {
      client.close();
      throw e;
    }
    return client;
  };

  /** Connects machine `id` again after its client gave up on it as incompatible (it has updated since). */
  reconnect = (id: string): void => this.connectEntry(id);

  /** Loads the remembered versions; what this run already saw wins. */
  private restoreVersions = async (): Promise<void> => {
    let stored: unknown;
    try {
      stored = (await this.localApi.request('uiState.get', { key: VERSIONS_KEY })).value;
    } catch {
      return;
    }
    if (typeof stored !== 'object' || stored === null) return;
    for (const [id, v] of Object.entries(stored)) {
      const seen = v as Partial<SeenVersion> | null;
      if (typeof seen?.version !== 'string' || id in this.versions) continue;
      const kept = {
        version: seen.version,
        canUpdate: seen.canUpdate === true,
        keepsRecord: seen.keepsRecord === true,
      };
      this.versions[id] = kept;
      const e = this.paired.find((x) => x.id === id);
      if (e && e.version === null) Object.assign(e, kept);
    }
  };

  /** Notes the version a machine's last hello reported, and keeps it. */
  private recordHello = (id: string, hello: ServiceClient['lastHello']): void => {
    const e = this.paired.find((x) => x.id === id);
    if (!e || !hello || typeof hello.serviceVersion !== 'string') return;
    const seen = {
      version: hello.serviceVersion,
      canUpdate: hello.machine?.capabilities.includes(UPDATE_CAPABILITY) ?? false,
      keepsRecord: keepsRecord(hello.machine),
    };
    Object.assign(e, seen);
    const before = this.versions[id];
    if (
      before?.version === seen.version &&
      before.canUpdate === seen.canUpdate &&
      before.keepsRecord === seen.keepsRecord
    )
      return;
    this.versions[id] = seen;
    this.saveVersions();
  };

  private saveVersions = (): void => {
    quietly(this.localApi.request('uiState.set', { key: VERSIONS_KEY, value: this.versions }));
  };

  rename = async (id: string, name: string): Promise<void> => {
    const m = await this.localApi.request('machines.update', { machineId: id, name });
    this.applyOne(m);
  };

  setAddress = async (id: string, address: string, port?: number): Promise<void> => {
    const m = await this.localApi.request('machines.update', {
      machineId: id,
      address,
      ...(port === undefined ? {} : { port }),
    });
    this.applyOne(m);
  };

  /** Replaces the machine's addresses (the first is the main one, the rest are tried after it). */
  setAddresses = async (id: string, addresses: string[], port?: number): Promise<void> => {
    const m = await this.localApi.request('machines.update', {
      machineId: id,
      addresses,
      ...(port === undefined ? {} : { port }),
    });
    this.applyOne(m);
  };

  /** Forgets the machine; true when it confirmed revoking this device (false: it still lists this PC). */
  remove = (id: string): Promise<boolean> => {
    // A second call while one is in flight shares it, so the first `finally` cannot clear the mark early.
    const running = this.removals.get(id);
    if (running) return running;
    const p = this.doRemove(id).finally(() => this.removals.delete(id));
    this.removals.set(id, p);
    return p;
  };

  private doRemove = async (id: string): Promise<boolean> => {
    // Marked first: a connect already awaiting the keychain or the unlock must not revive the client.
    this.removing.add(id);
    this.paired.find((m) => m.id === id)?.client.close();
    try {
      const { revoked } = await this.localApi.request('machines.remove', {
        machineId: id,
        revoke: true,
      });
      return revoked;
    } finally {
      await this.tokens.clear(id).catch(() => {});
      this.drop(id);
      this.removing.delete(id);
    }
  };

  private onLocalOpen = async (): Promise<void> => {
    // A new start of the local service: every machine gets a fresh hand-over after a 4404.
    this.rehanded.clear();
    const hello = this.localClient.hello;
    const machine = hello?.machine ?? null;
    if (!this.localEntry) {
      this.localEntry = {
        id: machine?.id ?? LOCAL_FALLBACK_ID,
        name: machine?.name ?? THIS_PC,
        address: '127.0.0.1',
        port: 0,
        local: true,
        status: 'on',
        info: machine,
        version: null,
        canUpdate: false,
        keepsRecord: keepsRecord(machine),
        client: this.localClient,
      };
    } else {
      this.localEntry.info = machine;
      this.localEntry.keepsRecord = keepsRecord(machine);
      if (machine) {
        this.localEntry.id = machine.id;
        this.localEntry.name = machine.name;
      }
      this.localEntry.status = 'on';
    }
    this.keepNewIcons();
    // Not awaited: the list must not wait for it; entries pick the versions up when it lands.
    void this.restoreVersions();
    try {
      this.apply(await this.localApi.request('machines.list', {}), true);
      this.everListed = true;
      for (const cb of this.listedCbs) cb();
    } catch {
      // The local link dropped again: the next open retries.
    }
  };

  /** Brings the entries in line with `list`; `reopen`: unlock and (re)connect all, as after a local (re)start. */
  private apply = (list: PairedMachine[], reopen: boolean): void => {
    const ids = new Set(list.map((m) => m.id));
    for (const e of [...this.paired]) if (!ids.has(e.id)) this.drop(e.id);
    // Keep the service's order.
    const order = new Map(list.map((m, i) => [m.id, i]));
    this.paired.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    for (const m of list) {
      const known = this.paired.some((e) => e.id === m.id);
      const entry = this.ensure(m);
      const moved = this.update(entry, m);
      if (reopen || (!known && this.pairing === 0)) this.connectEntry(entry.id);
      else if (moved) this.connectEntry(entry.id);
    }
    this.keepNewIcons();
  };

  private applyOne = (m: PairedMachine): void => {
    const entry = this.ensure(m);
    if (this.update(entry, m)) this.connectEntry(entry.id);
    this.keepNewIcons();
  };

  /** Creates the entry for `m` when missing (no connection yet). */
  private ensure = (m: PairedMachine): MachineEntry => {
    const existing = this.paired.find((e) => e.id === m.id);
    if (existing) return existing;
    const id = m.id;
    const client = this.makeClient({
      acceptProtocol: acceptsRemoteProtocol,
      dropGraceMs: LINK_DROP_GRACE_MS,
      onClose: (code) => this.onRelayClose(id, code),
      machineName: () => this.paired.find((x) => x.id === id)?.name ?? m.name,
      // Defence in depth (spec §6): the relay pins the certificate, and the
      // machine must also be the one paired. A service too old to say is let through.
      acceptHello: (hello) => {
        const seen = hello.machine?.id;
        if (seen === undefined || seen === id) return true;
        const e = this.paired.find((x) => x.id === id);
        if (e) {
          e.status = 'mismatch';
          e.info = null;
        }
        return false;
      },
    });
    client.onStatus((s) => {
      const e = this.paired.find((x) => x.id === id);
      if (!e) return;
      if (s === 'open') {
        this.everOn.add(id);
        this.rehanded.delete(id);
        this.stopUnlockRetry(id);
        e.status = 'on';
      } else if (s === 'incompatible') {
        e.status = 'incompatible';
        // onOpen never runs for it, but its hello still says the version.
        this.recordHello(id, client.lastHello);
      } else if (s !== 'closed' && e.status === 'on') e.status = 'unreachable';
    });
    client.onOpen(() => {
      const e = this.paired.find((x) => x.id === id);
      if (e) e.info = client.hello?.machine ?? null;
      this.recordHello(id, client.hello);
    });
    this.paired.push({
      id,
      name: m.name,
      address: m.address,
      addresses: m.addresses,
      port: m.port,
      local: false,
      status: 'connecting',
      info: null,
      version: this.versions[id]?.version ?? null,
      canUpdate: this.versions[id]?.canUpdate ?? false,
      keepsRecord: this.versions[id]?.keepsRecord ?? false,
      client,
    });
    const entry = this.paired.find((e) => e.id === id)!;
    for (const cb of this.added) cb(entry);
    return entry;
  };

  /** Copies the service's view onto the entry; true when the address or port changed. */
  private update = (entry: MachineEntry, m: PairedMachine): boolean => {
    const moved =
      entry.address !== m.address ||
      entry.port !== m.port ||
      (entry.addresses ?? []).join('\n') !== (m.addresses ?? []).join('\n');
    entry.name = m.name;
    entry.address = m.address;
    entry.addresses = m.addresses;
    entry.port = m.port;
    return moved;
  };

  private drop = (id: string): void => {
    const i = this.paired.findIndex((m) => m.id === id);
    if (i < 0) return;
    this.paired[i]!.client.close();
    this.paired.splice(i, 1);
    this.everOn.delete(id);
    this.rehanded.delete(id);
    this.stopUnlockRetry(id);
    if (Object.hasOwn(this.icons, id)) {
      const next = { ...this.icons };
      delete next[id];
      this.icons = next;
      this.saveIcons();
    }
    if (id in this.versions) {
      delete this.versions[id];
      this.saveVersions();
    }
    for (const cb of this.removedCbs) cb(id);
  };

  private onRelayClose = (id: string, code: number): 'retry' | 'stop' => {
    const e = this.paired.find((x) => x.id === id);
    const stop = (status: MachineStatus): 'stop' => {
      if (e) e.status = status;
      return 'stop';
    };
    // No machine or no token at the local service (4404), or our local token
    // refused (4401): e.g. it restarted and lost the token before it was handed
    // over again. The phone's core reads the token itself: none means it's gone.
    if (code === RELAY_CLOSE.locked || code === 4401) {
      if (this.tokens.heldByCore || this.rehanded.has(id)) return stop('locked');
      // Handed over again once; a relay that still closes so says Pair again.
      this.rehanded.add(id);
      if (e) e.status = 'connecting';
      this.connectEntry(id);
      return 'stop';
    }
    if (code === RELAY_CLOSE.mismatch) return stop('mismatch');
    if (code === RELAY_CLOSE.refused) return stop('refused');
    // A machine that is on stays so until its client says otherwise: at once,
    // or once the drop outlasts its grace (`LINK_DROP_GRACE_MS`).
    if (e && e.status !== 'on') {
      e.status =
        code === RELAY_CLOSE.unreachable || this.everOn.has(id) ? 'unreachable' : 'connecting';
    }
    return 'retry';
  };

  /**
   * Hands the keychain token (or `token`, just paired) to the local service and
   * (re)connects the machine's relay client. No token in the keychain: the
   * machine is locked (Pair again). A failed hand-over is only a wait
   * (Connecting…): tried again after a backoff, or at the next local open when
   * the local link is down. On the phone the core holds the tokens: only the
   * relay is (re)connected.
   */
  private connectEntry = (id: string, token?: string): void => {
    clearTimeout(this.unlockRetries.get(id)?.timer);
    void (async () => {
      if (this.removing.has(id) || !this.paired.some((e) => e.id === id)) return;
      // The core has the token already (it paired, and keeps it): straight to the relay.
      if (this.tokens.heldByCore) return this.openRelay(id);
      let t: string | null;
      try {
        t = token ?? (await this.tokens.get(id));
      } catch {
        // The keychain is unavailable (or its prompt dismissed): a few more tries, not forever.
        if (this.removing.has(id)) return;
        const r = this.retryOf(id);
        if (++r.keychainFails >= KEYCHAIN_TRIES) return this.lock(id);
        return this.unlockLater(id, true);
      }
      if (this.removing.has(id)) return;
      if (!t) return this.lock(id);
      this.retryOf(id).keychainFails = 0;
      try {
        await this.localApi.request('machines.unlock', { machineId: id, token: t });
      } catch (err) {
        const code = err instanceof RequestError ? err.code : '';
        // A token the service refuses (not 64 hex) or a machine it doesn't know: no retry passes.
        if (!PASSING_UNLOCK_ERRORS.has(code)) return this.lock(id);
        return this.unlockLater(id, code !== 'DISCONNECTED');
      }
      this.openRelay(id);
    })();
  };

  /** The token could not be handed over: Connecting…, and with `retry` tried again after a backoff. */
  private unlockLater = (id: string, retry: boolean): void => {
    const e = this.paired.find((x) => x.id === id);
    if (!e || this.removing.has(id)) return;
    // A relay still open works with the token the service already holds: nothing to retry
    // (a retry would reconnect it, dropping the working link).
    if (e.client.status === 'open') return this.stopUnlockRetry(id);
    e.status = 'connecting';
    // The local link is down: its next open hands every token over again.
    if (!retry) return;
    const r = this.retryOf(id);
    const wait = Math.min(UNLOCK_RETRY_MAX_MS, UNLOCK_RETRY_MIN_MS * 2 ** r.tries);
    r.tries++;
    clearTimeout(r.timer);
    r.timer = setTimeout(() => this.connectEntry(id), wait);
  };

  private retryOf = (id: string) => {
    let r = this.unlockRetries.get(id);
    if (!r) this.unlockRetries.set(id, (r = { tries: 0, keychainFails: 0 }));
    return r;
  };

  private stopUnlockRetry = (id: string): void => {
    clearTimeout(this.unlockRetries.get(id)?.timer);
    this.unlockRetries.delete(id);
  };

  /** (Re)connects the machine's relay client. */
  private openRelay = (id: string): void => {
    const e = this.paired.find((x) => x.id === id);
    if (!e || this.removing.has(id)) return;
    e.status = 'connecting';
    e.client.connect(this.opts.relayUrl(id), this.opts.localToken()).catch(() => {});
  };

  /** No usable token for the machine (none in the keychain, or refused by the service): Pair again. */
  private lock = (id: string): void => {
    const e = this.paired.find((x) => x.id === id);
    if (!e) return;
    this.stopUnlockRetry(id);
    e.client.close();
    e.status = 'locked';
  };
}

export const machines = new MachinesState();
