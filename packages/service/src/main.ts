import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_SWITCH_CAPABILITY,
  AGENT_TEAM_CAPABILITY,
  SMART_TEAM_CAPABILITY,
  TEAM_GOAL_CAPABILITY,
  TEAM_CREATE_CAPABILITY,
  TEAM_CHOICES_CAPABILITY,
  AUTO_RESUME_CAPABILITY,
  TODO_TOOLS_CAPABILITY,
  AWAY_CAPABILITY,
  CHAT_CREATE_EMPTY_CAPABILITY,
  CHAT_THREADS_CAPABILITY,
  CODEX_FORK_CAPABILITY,
  CODEX_CATALOG_CAPABILITY,
  YAP_CAPABILITY,
  CODEX_GOAL_CAPABILITY,
  CODEX_LOGIN_CAPABILITY,
  CODEX_REVIEW_CAPABILITY,
  CAPABILITIES,
  CLAUDE_LOGIN_CAPABILITY,
  CONTINUATION_CAPABILITY,
  FILES_BLAME_CAPABILITY,
  FILES_CAPABILITY,
  FILES_FORMAT_CAPABILITY,
  FILES_RESOLVE_CAPABILITY,
  FILES_DEFINITION_CAPABILITY,
  FILES_MANAGE_CAPABILITY,
  GIT_CAPABILITY,
  PULL_REQUESTS_CAPABILITY,
  MCP_CAPABILITY,
  MCP_CONFIG_CAPABILITY,
  POWER_CAPABILITY,
  PROCESSES_CAPABILITY,
  SHELL_CAPABILITY,
  TITLE_SUGGEST_CAPABILITY,
  PROTOCOL_VERSION,
  UPDATE_CAPABILITY,
  MACHINE_HISTORY_CAPABILITY,
  MEMORY_LIMIT_CAPABILITY,
  MACHINE_STATS_CAPABILITY,
  draftWithReturned,
  CONTINUATION_ERRORS,
  type ChatStatus,
  type EventMsg,
  type MachineInfo,
  type PhoneAccess,
} from '@threadgarden/protocol';
import pkg from '../package.json' with { type: 'json' };
import { nextSeqEpoch, seqBaseForEpoch } from './chat/event-log.js';
import { realTimers, type Timers } from './chat/live-session.js';
import { SessionHost } from './chat/session-host.js';
import { ClaudeLogin, envRefusal, removeTranscript } from './claude-login/login.js';
import { Handoffs } from './chat/handoffs.js';
import { RoutingSettingsCheck, routingSettingsPaths } from './chat/title-routing.js';
import { saveYapNotes, YapFormatter } from './chat/yap.js';
import { ChatTitles } from './chat/titles.js';
import { ChatTopics, TOPIC_OPENING } from './chat/topics.js';
import { resolveClaudeConfigDir } from './config.js';
import { acquireInstanceLock, isAlive, removeDiscovery, writeDiscovery } from './discovery.js';
import { ChatFiles } from './files/changes.js';
import { Definitions } from './files/definition.js';
import { FileIndex } from './files/file-index.js';
import { isInside, resolveInProject } from './files/project-path.js';
import { FilesStore } from './files/store.js';
import { FileWatches } from './files/watch.js';
import { findOnPath } from './which.js';
import { ExternalPoller, makeClaudeRunner, type ExternalSession } from './external/poller.js';
import { externalSortTimes } from './external/sort-times.js';
import { externalStatus } from './external/resume-safety.js';
import { Buckets } from './history/buckets.js';
import { Catalog, UNTITLED_TITLE, titleFor, type LiveChat } from './history/catalog.js';
import { openDb, type Db } from './history/db.js';
import { DeviceRegistry } from './machine/devices.js';
import { loadMachineIdentity } from './machine/identity.js';
import { PairedMachines } from './machine/paired-machines.js';
import { privateListenAddresses } from './machine/interfaces.js';
import { loadOrCreateTlsIdentity, type TlsIdentity } from './machine/tls.js';
import { Indexer } from './history/indexer.js';
import { FolderCheck, ProjectOrderNotifier } from './history/project-activity.js';
import { ProjectIcons, type FoundIcon } from './history/project-icons.js';
import { createQuickSearch } from './history/search.js';
import { subagentRevisions } from './history/subagent-files.js';
import { watchProjects } from './history/watcher.js';
import { createLogger, type Logger } from './logger.js';
import { serialRunner } from './serial.js';
import { DB_FILE, migrateDataDir } from './migrate-data-dir.js';
import { ChatStore } from './move/store.js';
import type { AgentAdapter, AgentSession, HistoryOptions } from './sdk/adapter.js';
import type { ClaudeFound, ClaudeProblem } from './sdk/claude-path.js';
import {
  buildSessionEnv,
  canBypassPermissions,
  WINDOWS_API_KEY_VARIABLE,
} from './sdk/real-adapter.js';
import { CopyStore } from './away/copies.js';
import { AwayDeliverer, connectToMachine } from './away/deliverer.js';
import { AwayQueue } from './away/queue.js';
import { registerAwayHandlers } from './server/handlers/away.js';
import { registerCopyHandlers } from './server/handlers/copies.js';
import { registerChatHandlers, type ChatHandlers } from './server/handlers/chat.js';
import { registerChatThreadHandlers } from './server/handlers/chat-threads.js';
import { registerCodexLoginHandlers } from './server/handlers/codex-login.js';
import { registerClaudeLoginHandlers } from './server/handlers/claude-login.js';
import { registerMcpHandlers } from './server/handlers/mcp.js';
import { claudeCliRunner, cliMcpConfig, type McpConfig } from './mcp/config.js';
import { registerShellHandlers } from './server/handlers/shell.js';
import { registerProcessHandlers } from './server/handlers/processes.js';
import { ProcessManager } from './processes/manager.js';
import { ProcessStore } from './processes/store.js';
import { killTreeEnv, type KillTreeEnv } from './shell/kill-tree.js';
import { loadPty, type PtyFactory } from './shell/pty.js';
import { shellLine, type ShellLine } from './shell/shell-line.js';
import { diskProjectFiles, type McpProjectFiles } from './mcp/project-files.js';
import { leaveCodexCommand } from './sdk/codex-leftovers.js';
import { isCodexSession } from './sdk/providers.js';
import { busyOf, MoveLocks, registerMoveHandlers, type MoveGit } from './server/handlers/move.js';
import { makeResumeChecker, registerExternalHandlers } from './server/handlers/external.js';
import { registerFileHandlers, type FilesDeps } from './server/handlers/files.js';
import { registerVcsHandlers } from './server/handlers/vcs.js';
import type { TrashEnv } from './files/trash.js';
import { registerProjectHandlers } from './server/handlers/projects.js';
import { systemTools, type Tools } from './projects/github.js';
import { ProjectMaker } from './projects/maker.js';
import { machineFor, registerMachineHandlers } from './server/handlers/machines.js';
import { registerHistoryHandlers } from './server/handlers/history.js';
import {
  registerPowerClientHandlers,
  registerPowerMachineHandlers,
} from './server/handlers/power.js';
import { IdleMonitor } from './power/idle.js';
import { ShutdownSequence } from './power/shutdown.js';
import { PowerStore } from './power/store.js';
import { detectWsl, windowsHost } from './power/windows-host.js';
import { registerMachineHistoryHandlers } from './server/handlers/machine-history.js';
import { registerMachineStatsHandlers } from './server/handlers/machine-stats.js';
import { HISTORY_INTERVAL_MS, MachineHistoryRecorder } from './machine/history.js';
import { MachineStatsSampler, type StatsSources } from './machine/stats.js';
import { readDistro } from './machine/distro.js';
import { findMemoryLimiter, type MemoryLimiter } from './machine/memory-limit.js';
import { registerMemoryLimitHandlers } from './server/handlers/memory-limit.js';
import { registerUpdateHandlers } from './server/handlers/update.js';
import { registerUsageHandlers } from './server/handlers/usage.js';
import { LatestRelease, type Fetch } from './update/github.js';
import { MachineUpdater, type Run, type Updater } from './update/updater.js';
import { PowerHub } from './power/hub.js';
import { REMOTE_PORT, startRemoteServer } from './server/remote-server.js';
import { Router, ServiceError } from './server/router.js';
import { createRelay, type Relay } from './server/relay.js';
import { startWsServer } from './server/ws-server.js';
import { Loops } from './chat/loops.js';
import { ScheduledSends } from './usage/scheduled.js';
import { AutoResumes } from './usage/auto-resume.js';
import { ThreadWiring } from './coordinator/wiring.js';
import { Vcs } from './vcs/repo.js';
import { UsageTracker, accountOf } from './usage/usage.js';

export const IDLE_EXIT_MS = 30 * 60_000;

/** Ends no process: the tree killer for an injected PTY, whose pids are no real processes. */
const INERT_KILL_TREE: KillTreeEnv = {
  platform: process.platform,
  signal: () => {},
  run: () => {},
};

/**
 * The idle check; it also ends on-hold chats' holds whose time ran out (v1.2,
 * ≤ 60 s late) and catches up on scheduled sends (v1.3 B; their own timer is
 * the precise one).
 */
const IDLE_CHECK_MS = 60_000;
/**
 * Right after a start the network may not be up yet: at boot the service can
 * start seconds before the Wi-Fi has its address, and a device waiting to
 * reach it (Turn on) should not wait for the next idle tick. So the listener
 * follows the addresses this often for the first `FAST_FOLLOW_FOR_MS`, then
 * only on the idle tick.
 */
const FAST_FOLLOW_MS = 3_000;
const FAST_FOLLOW_FOR_MS = 3 * 60_000;
/**
 * An idle tick this much later than its minute means the machine was asleep (or
 * stalled): the network may have changed, so the fast follow starts again.
 */
const RESUME_GAP_MS = 90_000;
/** How long a received message id is remembered; a retry comes within hours, not weeks. */
const RECEIVED_MESSAGE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** UI-state key of this machine's keep awake setting (it outlives a restart). */
const KEEP_AWAKE_KEY = 'power.keepAwake';
/** When a service with loops last ran (`Loops`). */
const LOOPS_ALIVE_KEY = 'loops.aliveAt';
/** A chat in a turn (working, waiting on the user): its next scheduled send waits (v1.3 B). */
const IN_TURN: ReadonlySet<ChatStatus> = new Set(['working', 'needsYou', 'unknown']);
/** Said in a chat whose scheduled message was due while the service was not running. */
export const LATE_NOTE =
  'This scheduled message went out late: Threadgarden was not running when it was due.';
export const LATE_RESUME_NOTE =
  'This chat continues late: Threadgarden was not running when the usage limit reset.';
/** UI-state key (`threadgarden.db`) of the last chat seq epoch (see `nextSeqEpoch`). */
const SEQ_EPOCH_KEY = 'service:seqEpoch';
/**
 * How long a closed sign-in process's id stays Threadgarden's own (`claude agents`
 * may still list it while it exits) before its leftovers are cleaned up.
 */
const LOGIN_HELPER_LINGER_MS = 5_000;
/** A live chat's "edited" list is read again at most this often (an edit seen live: at once). */
const LIVE_EDITED_MS = 10_000;

type ClaudeStatus = ClaudeFound | ClaudeProblem;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export type StartOptions = {
  dataDir: string;
  /**
   * pahub's data dir (spec v1.3 §9; `dataDir` itself for an override): its
   * `pahub.db` is copied to `threadgarden.db` once, before the service takes
   * its lock. The start fails while a pahub service still runs there. Unset:
   * no migration (tests, the mock service).
   */
  legacyDataDir?: string;
  /** Number of live sessions; they keep the service alive. Default: the session host's. */
  liveCount?: () => number;
  clock?: () => number;
  setInterval?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearInterval?: (t: NodeJS.Timeout) => void;
  installSignalHandlers?: boolean;
  logger?: Logger;
  /**
   * Enables history and chats: opens `threadgarden.db`, indexes sessions through
   * this adapter, watches `<claudeConfigDir>/projects`, serves the places API
   * and runs the session host (every `chat.*` method).
   */
  adapter?: AgentAdapter;
  /** Claude Code's config dir (`CLAUDE_CONFIG_DIR` or `~/.claude`); read-only for Threadgarden. */
  claudeConfigDir?: string;
  /** Overrides the session host as the source of Threadgarden-owned chats for lists and the poller. */
  live?: { list(): LiveChat[] };
  /**
   * External sessions snapshot. Overrides the built-in poller's (tests, or a
   * caller that polls itself); the poller still serves resume checks.
   */
  externals?: () => ExternalSession[];
  /** Where `claude` was found (or why not), as `findInstalledClaude` reports it. */
  claude?: ClaudeStatus;
  /**
   * Finds `claude` given Threadgarden's `claudePath` setting, when `claude` is not
   * passed; run at start and again whenever that setting changes.
   */
  locateClaude?: (settingPath: string | null) => Promise<ClaudeStatus>;
  /**
   * Runs `claude <args>` for the external-session poller. Defaults to spawning
   * the located `claude` when it was found at start; without either there is no poller.
   */
  externalRun?: (args: string[]) => Promise<string>;
  /** Builds the `claude agents` runner for a located `claude` (default: spawn it). */
  claudeRunner?: (claudePath: string) => (args: string[]) => Promise<string>;
  /** Approximate size budget (characters) of the chat history cache; see `registerChatHandlers`. */
  historyCacheChars?: number;
  /** The largest chat a move carries, and what imports hold together (default 512 MiB). */
  moveMaxBytes?: number;
  /** The git a move reads (`move.check`, `move.target`); default the real git. The mock fakes it. */
  moveGit?: MoveGit;
  /** What Threadgarden reads and writes of a project's MCP approvals (default: the real files). */
  mcpFiles?: McpProjectFiles;
  /**
   * The PTY behind `!` commands. `pty: null` turns the feature off; without this option the
   * PTY module is loaded at start (and the feature is off when it can't load). `line` is the
   * program that runs a command (default: Claude Code's own shell; tests inject a fake).
   * The same PTY runs project processes (the `processes` capability, with a database).
   * `killTree` ends a process's tree when it is stopped: the real signals, `pkill` and
   * `taskkill` for the loaded PTY, and nothing for an injected one unless given (a fake
   * PTY's pid is no process of its own, and must never be signalled).
   */
  shell?: {
    pty: PtyFactory | null;
    line?: (command: string) => ShellLine;
    killTree?: KillTreeEnv;
  };
  /** Adds and removes MCP servers (Claude Code's CLI). Default: the real CLI. */
  mcpConfig?: McpConfig;
  /** Test seam: replaces running `claude auth logout`. */
  claudeLogout?: () => Promise<void>;
  /** Runs `git` and `gh` for New project and Clone (default: the real ones); tests inject a fake. */
  projectTools?: Tools;
  /**
   * Base environment of session processes (default `process.env`). An
   * inherited `ANTHROPIC_API_KEY` is dropped (kept by a headless Linux service;
   * a native Windows worker takes `THREADGARDEN_ANTHROPIC_API_KEY` instead) and
   * Threadgarden's API key, when set, is added on top (`buildSessionEnv`).
   */
  sessionEnv?: NodeJS.ProcessEnv;
  /**
   * Timers for the session host (coalescing, idle reclaim) and `chat.end`'s
   * index wait; default Node timers.
   */
  sessionTimers?: Timers;
  /**
   * Whether a folder exists: a project's (v1.1 §4), and the parent of a chat
   * moved here (made when missing); default one `fs.stat` per folder.
   */
  folderStat?: (path: string) => Promise<boolean>;
  /** Where this machine's load is read (the mock makes it up); default the computer itself. */
  machineLoad?: StatsSources;
  /** Where a project's icon is looked up (v1.3 §5); default the project folder itself. */
  projectIconSearch?: (projectPath: string) => Promise<FoundIcon | null>;
  /** Fixed port and token (mock service, UI tests); default a random port and a fresh token. */
  port?: number;
  token?: string;
  /**
   * API-key-only configuration (spec §5.5; build flag `THREADGARDEN_API_KEY_ONLY`):
   * chats start or resume only with an API key set (`auth.setApiKey`), never
   * on the installed Claude Code's own sign-in.
   */
  apiKeyOnly?: boolean;
  /**
   * v1.4 headless (a machine desktops pair with): the service never exits when
   * idle (holds and scheduled sends are still looked after), listens for paired
   * devices over TLS and says `headless` in `hello.machine`. Needs `adapter`
   * (devices live in the database). Default: neither, as on a desktop.
   */
  headless?: boolean;
  /** The platform `hello` reports and capabilities follow. Default `process.platform` (tests replace it). */
  platform?: NodeJS.Platform;
  /**
   * Headless Linux only: the limit on this service's memory; null: none can be set. Default:
   * its systemd unit's (`findMemoryLimiter`), when it runs as one.
   */
  memoryLimiter?: MemoryLimiter | null;
  /** Headless Linux only: `systemctl poweroff`, or Windows' `shutdown.exe` in WSL. */
  poweroff?: () => Promise<void>;
  /**
   * What the machine runs on: `wsl` a worker in WSL on a Windows PC, which Windows
   * powers off and which says so in its machine info; null neither. Default:
   * detected once at start. Tests pass null, so a run inside WSL stays plain Linux.
   */
  host?: 'wsl' | null;
  /**
   * Tests and the mock: the bin `files.delete` uses (default: the machine's
   * own), so a run never fills a developer's real bin.
   */
  filesTrash?: Partial<TrashEnv>;
  /**
   * Headless only: the remote listener's port (default `REMOTE_PORT`; 0 = any
   * free one) and where it listens. `addresses` fixes the addresses (tests:
   * loopback; never re-read); otherwise `addressSource` (default this
   * machine's private IPv4 addresses) is read at start, every few seconds for
   * the first minutes and then on every idle tick, and the listener follows it
   * (Ruling R12). Without any address there is no
   * remote listener. `reachable` is the mock service's own (`mock.goAway`):
   * while it says no, no device gets in; `bin.ts` never sets it.
   */
  remote?: {
    port?: number;
    addresses?: string[];
    addressSource?: () => string[];
    reachable?: () => boolean;
    /**
     * The mock service's pretend restart: gets the function that closes every
     * paired device's sockets (they stay paired), each time the listener starts.
     */
    exposeDrop?: (drop: () => void) => void;
    /**
     * Tests only: awaited in every move of the listener, once the old one is
     * taken off and before anything is closed or started (a race's window).
     */
    moving?: () => Promise<void>;
  };
  /**
   * Random bytes for pairing codes (default `crypto.randomBytes`). Tests and
   * the mock service (`mock --remote --pairing-code`) fix the code with it;
   * `bin.ts` never sets it.
   */
  pairingRandom?: (n: number) => Buffer;
  /**
   * The version `hello` reports (default the package's). The mock service
   * changes it when it pretends to have updated.
   */
  serviceVersion?: () => string;
  /**
   * Updating (protocol 10). `fetch` is how GitHub is asked for the newest
   * release and for its files (default the global one); `latest` replaces that
   * lookup outright. `updater` replaces the machine's updater outright (the mock
   * service); otherwise `installBase`, `platform`, `arch` and `run` go to the real one.
   */
  update?: {
    fetch?: Fetch;
    latest?: Pick<LatestRelease, 'get'>;
    updater?: Updater;
    installBase?: string;
    platform?: NodeJS.Platform;
    arch?: NodeJS.Architecture;
    run?: Run;
  };
};

/** How long shutdown waits for work that uses the database: an index pass, a folder being removed. */
const DB_WORK_STOP_MS = 5_000;

export type ServiceHandle = {
  port: number;
  token: string;
  router: Router;
  /** The session host (present when an adapter was given). */
  host?: SessionHost;
  /** v1.3 B: plan usage and scheduled sends (present when an adapter was given). */
  usage?: UsageTracker;
  scheduled?: ScheduledSends;
  /** Protocol 9: the chats locked while a move exports them. */
  moveLocks: MoveLocks;
  /**
   * Forgets every move, as if none had happened (moved chats, their store,
   * the locks). For the mock service's test reset only: no method calls it.
   */
  forgetMoves(): Promise<void>;
  /** v1.4: where paired devices reach this service (headless, with a private address only). */
  remote?: { addresses: string[]; port: number };
  /** Sends an event to every local client and paired device. */
  broadcast: (e: { event: string; data: unknown }) => void;
  close(): Promise<void>;
  onClosed(cb: () => void): void;
};

/**
 * `startService`'s refusal when another service holds the data dir's lock: that
 * one runs on, so this is no failure of the service (two starts raced, say).
 */
export class AlreadyRunningError extends Error {
  constructor() {
    super('Threadgarden service is already running for this data directory');
    this.name = 'AlreadyRunningError';
  }
}

export const startService = async (opts: StartOptions): Promise<ServiceHandle> => {
  leaveCodexCommand();
  const { dataDir } = opts;
  const clock = opts.clock ?? Date.now;
  const setTimer = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = opts.clearInterval ?? ((t) => clearInterval(t));
  const log = opts.logger ?? createLogger(dataDir);
  const headless = opts.headless === true;
  // `!` commands need a PTY; without one (or `shell.pty: null`) the machine doesn't offer them.
  const pty = opts.shell ? opts.shell.pty : ((await loadPty(log)) ?? null);
  const shellCapability = pty ? [SHELL_CAPABILITY] : [];
  // Signing in to Claude needs a Claude adapter (the chats' runtime). The
  // API-key-only build never offers a claude.ai sign-in.
  const claudeLoginCapability =
    opts.adapter && opts.apiKeyOnly !== true ? [CLAUDE_LOGIN_CAPABILITY] : [];
  // Names on request (`chat.regenerateTitle`) need history to name chats from.
  const resumeCapability = opts.adapter ? [AUTO_RESUME_CAPABILITY] : [];
  const todoToolsCapability = opts.adapter ? [TODO_TOOLS_CAPABILITY] : [];
  const threadsCapability = opts.adapter ? [CHAT_THREADS_CAPABILITY] : [];
  const titleCapability = opts.adapter ? [TITLE_SUGGEST_CAPABILITY] : [];
  // Files in a chat (protocol 17) need chats to find the folders of; formatting,
  // finding them by their path ending, going to definitions, blame, the
  // Files tree's rename, delete and new folder, and Git in a chat too.
  const filesCapability = opts.adapter
    ? [
        FILES_CAPABILITY,
        FILES_FORMAT_CAPABILITY,
        FILES_RESOLVE_CAPABILITY,
        FILES_DEFINITION_CAPABILITY,
        FILES_BLAME_CAPABILITY,
        FILES_MANAGE_CAPABILITY,
        GIT_CAPABILITY,
        PULL_REQUESTS_CAPABILITY,
      ]
    : [];
  const platform = (opts.platform ?? process.platform) as MachineInfo['platform'];
  if (headless && !opts.adapter) throw new Error('A headless service needs history (an adapter)');
  /** A worker in WSL: only a headless machine is ever one. */
  const wsl = headless && (opts.host === undefined ? detectWsl() : opts.host === 'wsl');

  await mkdir(dataDir, { recursive: true });
  if (opts.legacyDataDir !== undefined) {
    await migrateDataDir({ dataDir, legacyDir: opts.legacyDataDir, log: (m) => log.info(m) });
  }
  const lock = await acquireInstanceLock(dataDir);
  if (!lock) throw new AlreadyRunningError();

  const token = opts.token ?? randomBytes(32).toString('hex');
  const router = new Router(log);
  /** Connected clients: local ones and paired devices. */
  let localClients = 0;
  let remoteClients = 0;
  let lastActive = clock();
  let closing: Promise<void> | null = null;
  const closedCallbacks: (() => void)[] = [];
  /** One shutdown step; a failure is logged and the shutdown carries on. */
  const step = async (name: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      log.error(`shutdown (${name}): ${errorText(err)}`);
    }
  };

  const updateFetch = opts.update?.fetch ?? fetch;
  // Sessions and the poller exist later; read them lazily.
  const updater: Updater =
    opts.update?.updater ??
    new MachineUpdater({
      dataDir,
      currentVersion: pkg.version,
      ...(opts.update?.installBase === undefined ? {} : { installBase: opts.update.installBase }),
      ...(opts.update?.platform === undefined ? {} : { platform: opts.update.platform }),
      ...(opts.update?.arch === undefined ? {} : { arch: opts.update.arch }),
      ...(opts.update?.run === undefined ? {} : { run: opts.update.run }),
      fetch: updateFetch,
      busyCount: async () => {
        const chats = (host?.list() ?? []).filter((c) => {
          const s = host?.get(c.sessionId);
          // A chat that only waits for its loop isn't stopped: that goes on after the update.
          const busy = s === undefined ? null : busyOf(s);
          return busy !== null && busy !== 'loop';
        });
        const external = (opts.externals ?? (() => poller?.snapshot() ?? []))().filter(
          (e) => e.status === 'busy' || e.state === 'working',
        );
        const queued = threads?.queuedCount() ?? 0;
        return chats.length + external.length + (processes?.runningCount() ?? 0) + queued;
      },
      processCount: () => processes?.runningCount() ?? 0,
      emit: (s) => broadcastRef.fn({ event: 'update.progress', data: s }),
      log,
    });
  /** A desktop's own updater looks after a desktop, whatever else is on the machine. */
  const canUpdate = (): boolean => headless && updater.supported();
  /** The Linux distribution, read once at start (only on Linux). */
  const distro = platform === 'linux' ? await readDistro() : undefined;
  const memoryLimiter =
    headless && platform === 'linux'
      ? opts.memoryLimiter === undefined
        ? await findMemoryLimiter()
        : opts.memoryLimiter
      : null;
  /** This machine's identity; it lives in the database, so there is none without one. */
  const machineOf = (d: Db): MachineInfo => {
    const { id, name } = loadMachineIdentity(d, os.hostname());
    return {
      id,
      name,
      platform,
      arch: opts.update?.arch ?? process.arch,
      headless,
      home: os.homedir(),
      // `away` is every service's (This PC too): it takes message and chat ids. It is added
      // here, not to `CAPABILITIES`, since a service of this build answers for it, like `power`.
      // `codex-fork` likewise: older services refuse to fork a Codex chat.
      // Native Windows has no power controller; WSL keeps the Linux power path.
      capabilities: headless
        ? [
            ...CAPABILITIES,
            AWAY_CAPABILITY,
            CODEX_FORK_CAPABILITY,
            CODEX_REVIEW_CAPABILITY,
            YAP_CAPABILITY,
            CODEX_GOAL_CAPABILITY,
            CODEX_CATALOG_CAPABILITY,
            ...(opts.adapter?.codexLoginEnv ? [CODEX_LOGIN_CAPABILITY] : []),
            MCP_CAPABILITY,
            MCP_CONFIG_CAPABILITY,
            CONTINUATION_CAPABILITY,
            AGENT_TEAM_CAPABILITY,
            SMART_TEAM_CAPABILITY,
            TEAM_GOAL_CAPABILITY,
            TEAM_CREATE_CAPABILITY,
            CHAT_CREATE_EMPTY_CAPABILITY,
            TEAM_CHOICES_CAPABILITY,
            AGENT_SWITCH_CAPABILITY,
            ...resumeCapability,
            ...todoToolsCapability,
            ...claudeLoginCapability,
            ...shellCapability,
            ...(processes ? [PROCESSES_CAPABILITY] : []),
            ...titleCapability,
            ...filesCapability,
            ...threadsCapability,
            ...(platform === 'linux' ? [POWER_CAPABILITY] : []),
            ...(canUpdate() ? [UPDATE_CAPABILITY] : []),
            MACHINE_STATS_CAPABILITY,
            ...(record ? [MACHINE_HISTORY_CAPABILITY] : []),
            ...(memoryLimiter ? [MEMORY_LIMIT_CAPABILITY] : []),
          ]
        : [
            ...CAPABILITIES,
            AWAY_CAPABILITY,
            CODEX_FORK_CAPABILITY,
            CODEX_REVIEW_CAPABILITY,
            YAP_CAPABILITY,
            CODEX_GOAL_CAPABILITY,
            CODEX_CATALOG_CAPABILITY,
            ...(opts.adapter?.codexLoginEnv ? [CODEX_LOGIN_CAPABILITY] : []),
            MCP_CAPABILITY,
            MCP_CONFIG_CAPABILITY,
            CONTINUATION_CAPABILITY,
            AGENT_TEAM_CAPABILITY,
            SMART_TEAM_CAPABILITY,
            TEAM_GOAL_CAPABILITY,
            TEAM_CREATE_CAPABILITY,
            CHAT_CREATE_EMPTY_CAPABILITY,
            TEAM_CHOICES_CAPABILITY,
            AGENT_SWITCH_CAPABILITY,
            ...resumeCapability,
            ...todoToolsCapability,
            ...claudeLoginCapability,
            ...shellCapability,
            ...(processes ? [PROCESSES_CAPABILITY] : []),
            ...titleCapability,
            ...filesCapability,
            ...threadsCapability,
            MACHINE_STATS_CAPABILITY,
            ...(record ? [MACHINE_HISTORY_CAPABILITY] : []),
          ],
      ...(distro ? { distro } : {}),
      // The platform stays linux, as its paths are; the app shows it as Windows (WSL).
      ...(wsl ? { host: 'wsl' as const } : {}),
    };
  };
  // None of these needs a database, so they are there whatever else is.
  registerUpdateHandlers(router, {
    latest: opts.update?.latest ?? new LatestRelease({ fetch: updateFetch, now: clock }),
    updater,
    supported: canUpdate,
  });
  const broadcastRef: { fn: (e: EventMsg) => void } = { fn: () => {} };
  const load = opts.machineLoad ? { sources: opts.machineLoad } : {};
  const statsSampler = new MachineStatsSampler({
    emit: (s) => broadcastRef.fn({ event: 'machine.stats', data: s }),
    onError: (err) => log.error(`machine stats: ${errorText(err)}`),
    ...load,
  });
  registerMachineStatsHandlers(router, { sampler: statsSampler });
  if (memoryLimiter) registerMemoryLimitHandlers(router, memoryLimiter);
  router.register('hello', async (p, ctx) => {
    // A device socket may want only some events (the phone's alert links).
    ctx.setEvents?.(p.events);
    return {
      serviceVersion: (opts.serviceVersion ?? (() => pkg.version))(),
      protocolVersion: PROTOCOL_VERSION,
      ...(db ? { machine: machineFor(ctx, machineOf(db)) } : {}),
    };
  });

  /** v1.2: runs once the catalog exists (the poller is created before it). */
  const bucketsRef: { onExternals: () => void } = { onExternals: () => {} };
  const claude: { current: ClaudeStatus | undefined } = { current: opts.claude };
  /** Session ids of the processes running a Claude sign-in: Threadgarden's own, not external chats. */
  const loginHelperIds = new Set<string>();
  /** Threadgarden's optional API key (§5.5): in memory only, never logged or stored. */
  let apiKey: string | null = null;
  /**
   * A session's environment (`buildSessionEnv`): a headless Linux service keeps
   * an inherited API key (its systemd unit's); a native Windows worker takes one
   * only from `THREADGARDEN_ANTHROPIC_API_KEY`, never from the user's own
   * `ANTHROPIC_API_KEY`.
   */
  const sessionEnvOptions =
    headless && platform === 'win32'
      ? { keyFrom: WINDOWS_API_KEY_VARIABLE }
      : { keepInheritedKey: headless };
  const sessionEnvOf = (): Record<string, string | undefined> =>
    buildSessionEnv(opts.sessionEnv ?? process.env, apiKey, sessionEnvOptions);
  /** A project process's: a chat's environment without the Settings API key. */
  const processEnvOf = (): Record<string, string | undefined> =>
    buildSessionEnv(opts.sessionEnv ?? process.env, null, sessionEnvOptions);
  let db: Db | undefined;
  /** The recording of this machine's load (with a database); `close` writes the minute under way. */
  let record: { close(): void } | undefined;
  /** Files in a chat: waits for its git runs and snapshots (set with the chats). */
  let closeFiles: (() => Promise<void>) | undefined;
  /** Git in a chat: stops watching the chats' repositories. */
  let closeVcs: (() => void) | undefined;
  /** The project file lists behind `@` mentions, quick open, links and search. */
  const fileIndex = new FileIndex();
  let power: PowerHub | undefined;
  /** Messages waiting for paired machines that are away (protocol 11; with a database). */
  let away: AwayDeliverer | undefined;
  let host: SessionHost | undefined;
  /**
   * Project processes (the `processes` capability): with a PTY, chats and a database.
   * A running one keeps the service, and a headless machine, up.
   */
  let processes: ProcessManager | undefined;
  /** Chats being moved to another machine (protocol 9). */
  const moveLocks = new MoveLocks(clock);
  /** The move methods (with a database); `close` stops their sweep. */
  let moveHandlers: { close(): void; forgetAll(): Promise<void> } | undefined;
  let indexing = { done: 0, total: 0 };
  let indexer: Indexer | undefined;
  let watcher: { close(): void } | undefined;
  let server: Awaited<ReturnType<typeof startWsServer>> | undefined;
  /** The remote listener (headless) while it listens; see `moveRemote`. */
  let remote: Awaited<ReturnType<typeof startRemoteServer>> | undefined;
  /**
   * What every remote listener starts with (headless, or a desktop while Let
   * my phone connect is on; with a database). None stops it following addresses.
   */
  let listen: { tls: TlsIdentity; devices: DeviceRegistry } | undefined;
  /** Let my phone connect is on (a desktop; a headless machine always listens). */
  let phoneAccessOn = false;
  /** The UI's connections to paired machines (with a database). */
  let relay: Relay | undefined;
  let poller: ExternalPoller | undefined;
  let projectOrder: ProjectOrderNotifier | undefined;
  /** New project and Clone (with a database); its running clones stop with the service. */
  let maker: ProjectMaker | undefined;
  let yap: YapFormatter | undefined;
  /** Idle tracking for idle shutdown (a headless machine's power control). */
  const idle =
    headless && platform === 'linux'
      ? new IdleMonitor({
          sessions: () => host?.list() ?? [],
          external: () => (opts.externals ?? (() => poller?.snapshot() ?? []))(),
          updating: () => updater.status().state === 'running',
          formatting: () => yap?.model.busy ?? false,
          processes: () => processes?.runningCount() ?? 0,
          queuedThreads: () => threads?.queuedCount() ?? 0,
          // null is "never"; 60 until the database is open.
          minutes: () => (db ? db.getSettings().idleShutdownMinutes : 60),
          now: clock,
        })
      : undefined;
  let powerMachine: ReturnType<typeof registerPowerMachineHandlers> | undefined;
  /** Idle and manual shutdown (headless, with a database). */
  let shutdown: ShutdownSequence | undefined;
  let buckets: Buckets | undefined;
  let titles: ChatTitles | undefined;
  let topics: ChatTopics | undefined;
  let usage: UsageTracker | undefined;
  let resumes: AutoResumes | undefined;
  let scheduled: ScheduledSends | undefined;
  let threads: ThreadWiring | undefined;
  /** The Git panel's and the threads' worktrees': their writes to one repository take turns. */
  const sharedVcs = new Vcs();
  let loops: Loops | undefined;
  /** The sends look at the chats' statuses; before that, they are the last run's, restored. */
  let sendsStarted = false;
  let startSync: (() => void) | undefined;
  const live = (): { list(): LiveChat[] } | undefined => opts.live ?? host;
  const claudeRunner = opts.claudeRunner ?? makeClaudeRunner;
  /** `claude agents` can run now: an injected runner, or a located `claude`. */
  const externalUsable = (): boolean => {
    const c = claude.current;
    return opts.externalRun !== undefined || (c !== undefined && 'path' in c);
  };

  const locate = async (settingPath: string | null): Promise<ClaudeStatus | undefined> => {
    if (!opts.locateClaude) return claude.current;
    try {
      return await opts.locateClaude(settingPath);
    } catch (err) {
      return { problem: 'unrunnable', detail: `Locating Claude Code failed: ${errorText(err)}` };
    }
  };
  const noteProblem = (c: ClaudeStatus | undefined): void => {
    if (c && !('path' in c)) log.warn(`claude: ${c.detail}`);
  };
  let locating = 0;
  /** Settles when the newest search for `claude` has (see `relocate`). */
  let located: Promise<void> = Promise.resolve();
  /**
   * Finds `claude` (at start, and again after the path setting changed); the
   * newest request wins. It runs in the background: `claude --version` can
   * take seconds (an npm install on Windows, a cold disk), and the UI must be
   * able to connect meanwhile. Requests that need the answer wait for it.
   */
  const relocate = (): Promise<void> => {
    const ticket = ++locating;
    located = locate(db?.getSettings().claudePath ?? null).then((found) => {
      if (ticket !== locating) return;
      claude.current = found;
      noteProblem(found);
      // External sessions show up now rather than at the next poll.
      if (found && 'path' in found) void poller?.refresh();
    });
    return located;
  };
  /** Waits for the search for `claude` in progress, if any. */
  const whenLocated = (): Promise<void> => located;

  let startedAt = 0;
  /** `service.json`, with where paired devices reach this service when it listens for them. */
  const writeOwnDiscovery = (port: number): Promise<void> =>
    writeDiscovery(dataDir, {
      pid: process.pid,
      port,
      token,
      version: pkg.version,
      protocolVersion: PROTOCOL_VERSION,
      startedAt,
      ...(remote ? { remotePort: remote.port, remoteAddresses: [...remote.addresses] } : {}),
    });
  const addressSource =
    opts.remote?.addressSource ?? (() => privateListenAddresses(os.networkInterfaces()));
  /** Where the remote listener should listen now, sorted; none when they cannot be read. */
  const wantedAddresses = (): string[] => {
    try {
      return [...(opts.remote?.addresses ?? addressSource())].sort();
    } catch (err) {
      log.error(`network addresses: ${errorText(err)}`);
      return [];
    }
  };
  /** Counts of a replaced listener's sockets closing late must not count. */
  let remoteGeneration = 0;
  let startupFinished = false;
  let reconciled = false;
  /**
   * An update counts as done only now: `done` is the apply script's cue to exit for
   * good, so a version that dies before this point has to be rolled back by it
   * (ruling R6). Runs once, when startup has finished and devices can reach this
   * version, whichever comes last. Not waited for: it can ask systemd, which has
   * no business holding up startup or a move of the listener.
   */
  const reconcileOnce = (): void => {
    if (reconciled || !startupFinished || !remote || closing) return;
    reconciled = true;
    void updater
      .reconcile()
      .catch((err: unknown) => log.error(`update reconcile: ${errorText(err)}`));
  };
  /**
   * Puts the remote listener on `addresses` (sorted; none stops it): the
   * current one is closed and a new one started with the same port, identity,
   * registry and router. A failed start is logged; the next tick tries again.
   */
  const moveRemote = async (addresses: string[]): Promise<void> => {
    // Without `listen` it only closes (Let my phone connect turned off clears it first).
    if (!listen && addresses.length > 0) return;
    const current = remote ? [...remote.addresses].sort() : [];
    if (current.length === addresses.length && current.every((a, i) => a === addresses[i])) {
      return;
    }
    const old = remote;
    remote = undefined;
    const generation = ++remoteGeneration;
    remoteClients = 0;
    statsSampler.setActive(localClients > 0);
    await opts.remote?.moving?.();
    if (old) {
      await step('remote server', () => old.close());
      log.info(`stopped listening for devices on ${old.addresses.join(', ')}`);
    }
    if (addresses.length === 0 || closing || !listen) return;
    const { tls, devices } = listen;
    try {
      const started = await startRemoteServer({
        addresses,
        port: opts.remote?.port ?? REMOTE_PORT,
        tls,
        devices,
        router,
        // Pairing sockets only while the owner has a code out (`threadgarden pair`).
        pairingOpen: () => devices.hasLiveCode(),
        ...(opts.remote?.reachable ? { reachable: opts.remote.reachable } : {}),
        ...(opts.remote?.exposeDrop ? { exposeDrop: opts.remote.exposeDrop } : {}),
        onClientCountChange: (n) => {
          if (generation !== remoteGeneration) return;
          remoteClients = n;
          statsSampler.setActive(localClients + remoteClients > 0);
          lastActive = clock();
        },
        // Anyone on the network can break a socket: those stay out of the default log.
        onError: (err, kind) => {
          if (kind === 'peer') log.debug(`remote socket: ${errorText(err)}`);
          else log.error(`remote server: ${errorText(err)}`);
        },
      });
      remote = started;
      const where = started.addresses.map((a) => `${a}:${started.port}`).join(', ');
      log.info(`listening for devices on ${where}`);
    } catch (err) {
      log.error(`listening for devices on ${addresses.join(', ')} failed: ${errorText(err)}`);
      return;
    }
    reconcileOnce();
  };
  /** The move in progress, if any (one at a time; `close()` waits for it). */
  let following: Promise<void> | undefined;
  /** On every idle tick (and often soon after start): the listener follows the machine's addresses (Ruling R12). */
  const followAddresses = (): void => {
    const local = server;
    if (!listen || !local || following || closing) return;
    following = (async () => {
      const before = remote;
      await moveRemote(wantedAddresses());
      if (remote !== before && !closing) await writeOwnDiscovery(local.port);
    })()
      .catch((err: unknown) => log.error(`following network addresses: ${errorText(err)}`))
      .finally(() => {
        following = undefined;
      });
  };

  try {
    if (opts.adapter) {
      const opened = openDb(path.join(dataDir, DB_FILE));
      db = opened;
      opened.pruneReceivedMessages(clock() - RECEIVED_MESSAGE_KEEP_MS);
      // This machine's last 24 hours, recorded from now on whether or not anybody is connected.
      // By a sampler of its own: the other one stops when nobody is, and each measures the CPU
      // since its own last reading.
      const onRecordError = (err: unknown) => log.error(`machine history: ${errorText(err)}`);
      const recorder = new MachineHistoryRecorder(opened.raw, {
        now: clock,
        onError: onRecordError,
      });
      const recordSampler = new MachineStatsSampler({
        emit: recorder.add,
        now: clock,
        intervalMs: HISTORY_INTERVAL_MS,
        onError: onRecordError,
        ...load,
      });
      recordSampler.setActive(true);
      record = {
        close: () => {
          recordSampler.stop();
          recorder.flush();
        },
      };
      registerMachineHistoryHandlers(router, { recorder });
      opts.adapter.configure?.(opened.getSettings());
      // One registry for the handlers and the remote listener: the live pairing
      // code and the revoke listeners belong to it.
      const devices = new DeviceRegistry(
        opened.raw,
        opts.pairingRandom ? { random: opts.pairingRandom } : {},
      );
      let tls: TlsIdentity | undefined;
      /** The desktop's identity, made the first time Let my phone connect is on, kept after. */
      let phoneTls: TlsIdentity | undefined;
      const loadTls = (): Promise<TlsIdentity> =>
        loadOrCreateTlsIdentity(dataDir, machineOf(opened).name, {
          onRegenerate: (reason) =>
            log.warn(
              `TLS identity was ${reason}; created a new one — paired devices must pair again`,
            ),
        });
      if (!headless && opened.getPhoneAccess()) {
        // The owner left it on: listening again from the start, with the same certificate.
        // A certificate that can't be had doesn't stop the service: it starts not listening.
        try {
          phoneTls = await loadTls();
          phoneAccessOn = true;
          listen = { tls: phoneTls, devices };
        } catch (err) {
          log.error(
            `Let my phone connect: the certificate could not be loaded, so not listening for the phone: ${errorText(err)}`,
          );
        }
      }
      if (headless) {
        // Loaded up front, whether or not there is an address yet: the handlers
        // get it once, and `pair.proof` always has it on a headless machine.
        tls = await loadOrCreateTlsIdentity(dataDir, machineOf(opened).name, {
          onRegenerate: (reason) =>
            log.warn(
              `TLS identity was ${reason}; created a new one — paired devices must pair again`,
            ),
        });
        listen = { tls, devices };
      }
      // The machines this one pairs with, and the relay to them (v1.4).
      const paired = new PairedMachines(opened.raw);
      const machineRelay = createRelay({
        machines: paired,
        onLinkFailed: (machineId, err) =>
          log.debug(`relay to machine ${machineId}: ${errorText(err)}`),
        // The machine is up: messages whose start gave up on it go now (R17).
        onLinkOpened: (machineId) => away?.onReachable(machineId),
        log,
      });
      relay = machineRelay;
      // machine.*, pairing, devices and machines.* (v1.4); none of them without a database.
      // What the desktop keeps of each paired machine, for when it is off (protocol 11).
      const copies = new CopyStore(opened.raw, clock, { warn: (m) => log.warn(m) });
      registerCopyHandlers(router, { store: copies });
      // Power switches of the paired machines (v1.4): local only, never polled.
      const hub = new PowerHub(opened, { log: { warn: (m) => log.warn(m) } });
      power = hub;
      // Messages written while a paired machine is away go out from here (protocol 11).
      const deliverer = new AwayDeliverer({
        queue: new AwayQueue(opened.raw, clock),
        machines: paired,
        power: hub,
        connect: connectToMachine(paired),
        // This desktop's own business: never told to its devices.
        emit: (e) => server?.broadcast(e),
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        log,
      });
      away = deliverer;
      registerAwayHandlers(router, { deliverer, machines: paired });
      registerMachineHandlers(router, {
        db: opened,
        copies,
        away: deliverer,
        devices,
        identity: () => machineOf(opened),
        // A desktop proves with its certificate once it has one (Let my phone connect).
        ...(tls ? { tls } : { tls: () => phoneTls }),
        paired,
        relay: machineRelay,
        // Paired machines are this machine's business: never told to its devices.
        emitLocal: (e) => server?.broadcast(e),
      });
      registerPowerClientHandlers(router, { hub });

      // Let my phone connect (local only): its own row, never a setting a device may change.
      const phoneState = (): PhoneAccess => ({
        enabled: headless || phoneAccessOn,
        addresses: remote ? [...remote.addresses] : [],
        port: remote ? remote.port : (opts.remote?.port ?? REMOTE_PORT),
      });
      /**
       * Turns it on or off; one at a time. A switch holds the listener's slot
       * (`following`) while it runs, so the address-follow tick can't start or
       * move a listener under it, and `close()` waits for it.
       */
      let switching: Promise<void> = Promise.resolve();
      const switchPhoneAccess = (enabled: boolean): Promise<void> => {
        const next = switching.then(async () => {
          while (following) await following;
          if (closing) throw new ServiceError('CLOSING', 'The service is stopping');
          const work = (async () => {
            if (enabled) {
              // The certificate first: if it can't be had, nothing is saved and nothing listens.
              phoneTls ??= await loadTls();
              opened.setPhoneAccess(true);
              phoneAccessOn = true;
              listen = { tls: phoneTls, devices };
              await moveRemote(wantedAddresses());
            } else {
              opened.setPhoneAccess(false);
              phoneAccessOn = false;
              // Cleared before the close: nothing can bring a listener back meanwhile.
              listen = undefined;
              // Closing the listener closes every device socket at once; the pairings stay.
              await moveRemote([]);
            }
            if (server && !closing) await writeOwnDiscovery(server.port);
            server?.broadcast({ event: 'phoneAccess.changed', data: phoneState() });
          })();
          const slot = work.then(
            () => {},
            () => {},
          );
          following = slot;
          try {
            await work;
          } finally {
            if (following === slot) following = undefined;
          }
        });
        switching = next.catch(() => {});
        return next;
      };
      router.register('phoneAccess.get', async () => phoneState(), { localOnly: true });
      router.register(
        'phoneAccess.set',
        async ({ enabled }) => {
          if (headless) {
            throw new ServiceError('HEADLESS', 'A headless machine always listens for its devices');
          }
          await switchPhoneAccess(enabled);
          return phoneState();
        },
        { localOnly: true },
      );
      // This machine's own power control: open to paired devices, announced to all.
      if (idle) {
        // Keep awake outlives a restart (an expired `until` comes back as off).
        idle.restoreKeepAwake(opened.getUiState(KEEP_AWAKE_KEY));
        const store = new PowerStore(dataDir);
        // Sessions and scheduled sends exist once history is set up below; read them lazily.
        shutdown = new ShutdownSequence({
          store,
          idle,
          // A chat started moments ago is not in the index until its transcript is read.
          dirs: () => {
            const live = (host?.list() ?? [])
              .filter((c) => c.live && c.cwd !== '')
              .map((c) => ({ cwd: c.cwd, sessionId: c.sessionId }));
            return [...live, ...opened.recentCwds()];
          },
          scheduled: () => scheduled?.list() ?? [],
          stopAll: async () => {
            threads?.cutOff();
            host?.stopAll();
          },
          ...(opts.poweroff
            ? { poweroff: opts.poweroff }
            : wsl
              ? { windows: windowsHost({ log }) }
              : {}),
          now: clock,
          emit: (s) => powerMachine?.publish(s),
          log,
        });
        powerMachine = registerPowerMachineHandlers(router, {
          store,
          idle,
          shutdown,
          emit: (e) => broadcastRef.fn(e),
          persistKeepAwake: (k) => opened.setUiState(KEEP_AWAKE_KEY, k),
        });
        // A cut still armed must never fire on this running machine (Review Focus 1).
        shutdown.onStart().catch((err: unknown) => log.warn(`power: at start: ${errorText(err)}`));
      }
    }
    const found = claude.current;
    noteProblem(found);

    // A poller exists whenever `claude` can be (re)located or was found: the
    // runner follows the current `claude`, and polling pauses while it is missing.
    const run =
      opts.externalRun ??
      (opts.locateClaude || (found && 'path' in found)
        ? (args: string[]) => {
            const c = claude.current;
            return c && 'path' in c
              ? claudeRunner(c.path)(args)
              : Promise.reject(new Error('Claude Code is not available'));
          }
        : undefined);
    if (run || opts.adapter?.externalSessions) {
      poller = new ExternalPoller(
        run ?? (() => Promise.reject(new Error('Claude Code is not available'))),
        // Only *live* Threadgarden chats are Threadgarden's own processes. A paused or failed
        // chat has none, so one that is running now runs in a terminal (§4.4).
        // v1.2 C1: so are the title and topic queries Threadgarden runs (`claude` lists them while they run).
        () =>
          new Set([
            ...(live()?.list() ?? []).filter((c) => c.live).map((c) => c.sessionId),
            ...(yap?.model.ids() ?? []),
            ...(titles?.runningIds() ?? []),
            ...(topics?.runningIds() ?? []),
            ...loginHelperIds,
          ]),
        (e) => {
          // v1.2: archived chats running elsewhere return to Active first.
          if (e.event === 'external.changed') {
            try {
              bucketsRef.onExternals();
            } catch (err) {
              log.error(`auto-unarchive: ${errorText(err)}`);
            }
          }
          broadcastRef.fn(e);
        },
        {
          enabled: () => externalUsable() && (db?.getSettings().externalPolling ?? true),
          ...(opts.adapter?.externalSessions
            ? {
                codex: () => opts.adapter!.externalSessions!(),
                codexEnabled: () => db?.getSettings().externalPolling ?? true,
              }
            : {}),
          onError: (err) => log.error(`external poller: ${String(err)}`),
        },
      );
    }
    const resumeCheck = makeResumeChecker({
      canResumeAutomatically: async (id) => (await host?.canResumeAutomatically(id)) ?? false,
      onError: (err, context) => log.error(`${context}: ${errorText(err)}`),
      ...(poller ? { poller } : {}),
      located: whenLocated,
      externalUsable,
      lastModifiedOf: (id) => db?.getSession(id)?.lastModified,
      now: clock,
    });

    /** Files in a chat: set with the chats (they need a chat's folder). */
    let filesDeps: FilesDeps | undefined;
    if (opts.adapter && db) {
      const adapter = opts.adapter;
      const opened = db;
      const claudeDir = opts.claudeConfigDir ?? resolveClaudeConfigDir(process.env, os.homedir());
      const epoch = nextSeqEpoch(opened.getUiState(SEQ_EPOCH_KEY));
      opened.setUiState(SEQ_EPOCH_KEY, epoch);
      const onError = (err: unknown, context: string) => log.error(`${context}: ${errorText(err)}`);
      const projectsChanged = () => broadcastRef.fn({ event: 'projects.changed', data: {} });
      // v1.1 §4: project folders that no longer exist (stat only, cached).
      const folders = new FolderCheck({
        onChange: projectsChanged,
        onError,
        ...(opts.folderStat ? { stat: opts.folderStat } : {}),
      });
      const projectOrderRef: { current?: ProjectOrderNotifier } = {};
      /** v1.2 C1: set once the catalog exists (after the session host). */
      const titlesRef: { current?: ChatTitles } = {};
      /** Protocol 14: set once the session host exists. */
      const loginRef: { current?: ClaudeLogin } = {};
      /** Continuing chats after a usage limit; set once the scheduled sends exist. */
      const resumesRef: { current?: AutoResumes } = {};
      /** Coordinator threads; set once the chat handlers exist. */
      const threadsRef: { current?: ThreadWiring } = {};
      /** For what may tell of a chat's row: a thread's shows under its coordinator. */
      const broadcastChats = (e: EventMsg): void =>
        broadcastRef.fn(threadsRef.current?.withCoordinators(e) ?? e);
      const inactiveAgent = (id: string): boolean => {
        const pair = opened.agentPair(id);
        return pair !== undefined && pair.activeId !== id;
      };
      const requireScheduledAgent = (id: string): void => {
        if (inactiveAgent(id))
          throw new ServiceError(
            CONTINUATION_ERRORS.inactive,
            'Switch back to this agent before scheduling messages for it.',
          );
      };
      const canResume = (id: string): boolean =>
        !inactiveAgent(id) && (resumesRef.current?.canResume(id) ?? false);
      /** First, so the state sent next already says what will continue by itself. */
      const settleResumes = (): void => {
        try {
          resumesRef.current?.usageChanged();
          threadsRef.current?.resumesChanged();
        } catch (err) {
          onError(err, 'auto-resume');
        }
      };
      // v1.3 B: the account's plan usage, from every session's rate-limit events.
      const usageTracker = new UsageTracker({
        raw: opened.raw,
        now: clock,
        emit: () => {
          settleResumes();
          broadcastRef.fn({
            event: 'usage.changed',
            data: {
              ...usageTracker.state(),
              ...(adapter.requireCodex ? { providers: { codex: codexUsageTracker.state() } } : {}),
            },
          });
          // Its stored account is the machine's Claude account (sent only when it changed).
          loginRef.current?.publish();
        },
        timers: opts.sessionTimers ?? realTimers,
        onError,
        canResume,
      });
      const codexUsageTracker = new UsageTracker({
        runtime: 'codex',
        raw: opened.raw,
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        onError,
        canResume,
        emit: () => {
          settleResumes();
          broadcastRef.fn({
            event: 'usage.changed',
            data: { ...usageTracker.state(), providers: { codex: codexUsageTracker.state() } },
          });
        },
      });
      const trackerFor = (id?: string) =>
        id && isCodexSession(id) ? codexUsageTracker : usageTracker;
      usage = usageTracker;
      /** Set once the chat handlers exist (scheduled sends go out through `chat.send`). */
      const scheduledRef: { current?: ScheduledSends } = {};
      /** Set once the chat handlers exist (a loop's chat resumes, and runs, through them). */
      const chatHandlersRef: { current?: ChatHandlers } = {};
      // Loops outlive their chat's process: a restart, an update, a crash, a sign-in.
      const chatLoops: Loops = new Loops({
        raw: opened.raw,
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        live: (id) => host?.get(id)?.live === true,
        free: (id) => {
          const s = host?.get(id);
          if (!s?.live || s.status !== 'idle' || s.pendingRequests().length > 0) return false;
          return !moveLocks.isLocked(id) && !chatHandlersRef.current?.teamRunning(id);
        },
        limited: (id) => resumesRef.current?.holds(id) ?? false,
        signedOut: () => loginRef.current?.state().expired === true,
        gone: (id) => chatStore.isAway(id) || inactiveAgent(id),
        archived: (id) => opened.metaOf(id).bucket === 'archived',
        historyAt: async (id) =>
          (await adapter.getSessionInfo(id, chatStore.historyOf(id)))?.lastModified,
        alive: {
          get: () => {
            const at = opened.getUiState(LOOPS_ALIVE_KEY);
            return typeof at === 'number' ? at : undefined;
          },
          set: (at) => opened.setUiState(LOOPS_ALIVE_KEY, at),
        },
        resume: async (id, wanted) => {
          if (moveLocks.isLocked(id)) throw new Error('This chat is being moved');
          await chatHandlersRef.current!.resumedOrLive(id, wanted);
        },
        send: async (sessionId, text, wanted) => {
          await chatHandlersRef.current!.send({ sessionId, text, wanted, quiet: true });
          // An automatic message that failed is settled by this run.
          resumesRef.current?.forget(sessionId);
        },
        note: (id, text) => host?.get(id)?.note('info', text),
        onError,
      });
      loops = chatLoops;
      /** Title and project of a chat for notifications (`needsYou`, `scheduledSent`). */
      const describeChat = (id: string): { title?: string; projectName?: string } => {
        const row = opened.getSession(id);
        if (!row) {
          // Not indexed yet: Threadgarden's own title of it, if any (v1.2 C1).
          const title = titleFor(opened.metaOf(id));
          return title === UNTITLED_TITLE ? {} : { title };
        }
        const project = opened.listProjects().find((p) => p.projectId === row.projectId);
        return {
          title: titleFor(row),
          ...(project ? { projectName: project.displayName } : {}),
        };
      };
      const catalogRef: { current?: Catalog } = {};
      const mcpRef: { current?: { refresh(id: string): Promise<void> } } = {};
      const shellLineOf =
        opts.shell?.line ??
        ((command: string) =>
          shellLine(command, {
            platform: process.platform,
            env: process.env,
            // Programs only (`.exe` on Windows): a `.cmd` needs a shell around it.
            which: (name) => findOnPath(name, { exts: ['.exe'] }),
            exists: existsSync,
          }));
      // Protocol 16: the history files `chat.continue` hands over, gone after their first good turn.
      const handoffs = new Handoffs({
        dir: path.join(dataDir, 'handoffs'),
        now: clock,
        onError,
        exists: (id) => sessionHost.get(id) !== undefined || opened.getSession(id) !== undefined,
      });
      // Files in a chat (protocol 17). History reads go through the chat store once it exists.
      const historyRef: { of: (id: string) => HistoryOptions } = { of: () => ({}) };
      const chatFiles = new ChatFiles({
        store: new FilesStore(opened.raw),
        transcripts: {
          main: (id) => adapter.getSessionMessages(id, historyRef.of(id)),
          ...(adapter.getSubagentMessages
            ? {
                agent: (id: string, agentId: string) =>
                  adapter.getSubagentMessages!(id, agentId, historyRef.of(id)),
              }
            : {}),
          ...(adapter.listSubagents
            ? { listAgents: (id: string) => adapter.listSubagents!(id, historyRef.of(id)) }
            : {}),
          recordedCwd: async (id) => (await adapter.getSessionInfo(id, historyRef.of(id)))?.cwd,
        },
        now: clock,
        // "Edited" is read again when the transcript may have changed: indexed again, or
        // (a live chat) every few seconds at most. An edit seen live reads it at once.
        revision: (id) => {
          const live = sessionHost.get(id)?.live === true;
          const slot = live ? Math.floor(clock() / LIVE_EDITED_MS) : '';
          return `${opened.getSession(id)?.lastModified ?? ''}:${slot}`;
        },
        // A file a live turn made is found by a link to it at once.
        onFileWritten: (cwd) => fileIndex.invalidate(cwd),
        onError,
      });
      if (pty) {
        processes = new ProcessManager({
          pty,
          line: shellLineOf,
          env: processEnvOf,
          store: new ProcessStore(opened.raw, process.platform),
          platform: process.platform,
          emit: (e) => broadcastRef.fn(e),
          folderReady: async (folder) => threadsRef.current?.requireFolderOf(undefined, folder),
          now: clock,
          timers: opts.sessionTimers ?? realTimers,
          killTree: opts.shell ? (opts.shell.killTree ?? INERT_KILL_TREE) : killTreeEnv(),
        });
      }
      const definitions = new Definitions({ index: fileIndex, log: (m) => log.warn(m) });
      closeFiles = async () => {
        await chatFiles.close();
        await definitions.close();
      };
      const fileWatches = new FileWatches({
        resolve: (cwd, rel) => resolveInProject(cwd, rel, { allowMissing: true }),
        // A chat archived, moved away, deleted or now in another folder: its watches go.
        keep: async (id, cwd) => {
          if (opened.metaOf(id).bucket === 'archived') return false;
          if (opened.getMovedChat(id)?.state === 'away') return false;
          const now = await filesDeps?.cwdOf(id).catch(() => undefined);
          return !!now && isInside(now, cwd) && isInside(cwd, now);
        },
        onError,
      });
      /** The chat is gone from here, or stopped (ended, moved, archived): its files' state goes. */
      const releaseFiles = (id: string): void => {
        fileWatches.dropChat(id);
        chatFiles.forget(id);
      };
      const sessionHost: SessionHost = new SessionHost({
        adapter,
        // A continuation target may read its history's folder, on every start, while it waits.
        readableDirs: (id) => handoffs.readableDirs(id),
        // The `threadgarden` tools' `open_tabs`: what the chat's connections have open.
        openTabs: (id) => fileWatches.openPaths(id),
        // The rest of the `threadgarden` tools: the chat folder's saved commands, and its
        // scheduled sends (made later below; looked up when a tool runs).
        tgTools: (id, cwd) => {
          const pm = processes;
          const threadTools = threadsRef.current?.toolsFor(id);
          return {
            ...(threadTools ? { threads: threadTools } : {}),
            ...(threadsRef.current?.isThread(id) ? { isThread: true as const } : {}),
            ...(pm
              ? {
                  processes: {
                    agent: pm.agent(cwd),
                    list: () => pm.list(cwd),
                    save: (c) => pm.saveCommand(cwd, c),
                    remove: (cmd) => pm.deleteCommand(cwd, cmd),
                    order: (ids) => pm.orderCommands(cwd, ids),
                  },
                }
              : {}),
            followUps: {
              pending: () => scheduled?.list(id).filter((x) => x.state === 'pending').length ?? 0,
              schedule: (text, sendAt) => {
                if (!scheduled)
                  throw new ServiceError('UNAVAILABLE', 'Scheduling is not ready yet.');
                requireScheduledAgent(id);
                scheduled.create({ sessionId: id, text, sendAt });
              },
            },
          };
        },
        registry: opened,
        claudePath: () => {
          const c = claude.current;
          return c && 'path' in c ? c.path : '';
        },
        env: sessionEnvOf,
        emit: (e) => emitChat(e),
        now: clock,
        ...(opts.sessionTimers ? { timers: opts.sessionTimers } : {}),
        isPinned: (id) => opened.isSessionPinned(id),
        codexRuntimeAvailable: () => poller?.providerAvailable('codex') ?? false,
        isMoving: (id) => moveLocks.isLocked(id),
        // A chat with no transcript yet (a team's pending agent, one started without a
        // message) starts again as a new one rather than resuming.
        notStarted: (id) => opened.notStarted(id),
        // A `!` command's entries give a chat started without a message its transcript.
        onAppended: (id) => opened.chatStarted(id),
        getSettings: () => opened.getSettings(),
        getPermissionMode: (id) => opened.getPermissionMode(id),
        onPermissionMode: (id, mode) => opened.setPermissionMode(id, mode),
        canBypass: canBypassPermissions,
        describe: describeChat,
        onError,
        onMcpChange: (id) => void mcpRef.current?.refresh(id),
        machineName: () => machineOf(opened).name,
        // Protocol 14: a turn failing on login marks this machine's sign-in expired.
        onLogin: (id, ok) => {
          if (isCodexSession(id)) return;
          loginRef.current?.noteLogin(ok);
          if (ok) topics?.signedIn();
        },
        ...(pty ? { shell: { pty, line: shellLineOf } } : {}),
        seqBase: seqBaseForEpoch(epoch),
        // v1.1 "Your turn": Threadgarden's own record of the turn end; lists show the chat unread.
        // A turn end that waits for the chat's agents only moves it up until they are done.
        onTurnEnded: (id, at, ok, yourTurn) => {
          if (yourTurn) threadsRef.current?.noteYourTurn(id, at);
          else opened.raiseSortAt(id, at);
          // A target that failed (a limit, a sign-in) keeps its history for the retry.
          if (ok) handoffs.turnEnded(id);
          emitChat({ event: 'sessions.changed', data: { sessionIds: [id] } });
          const cwd = sessionHost.get(id)?.cwd;
          if (cwd) titlesRef.current?.turnEnded(id, cwd);
          // A turn that waits for the chat's agents was a success (`onYourTurn`).
          if (yourTurn) threadsRef.current?.turnEnded(id, ok);
        },
        onTurnStopped: (id) => threadsRef.current?.turnEnded(id, false),
        onAutomaticReturned: (id) => threadsRef.current?.returned(id),
        onYourTurn: (id, at) => {
          threadsRef.current?.turnEnded(id, true);
          threadsRef.current?.noteYourTurn(id, at);
          emitChat({ event: 'sessions.changed', data: { sessionIds: [id] } });
        },
        // The sidebar moves a chat on the user's messages and on handoffs (the
        // turn's end above, a request or question here), never on streamed
        // output. The `chat.status` that follows carries the new `sortAt`, so
        // lists move the chat without asking for their pages again.
        onUserMessage: (id, at) => {
          opened.raiseSortAt(id, at);
          // Files in a chat: the commit this chat starts from, on its first turn here.
          const cwd = sessionHost.get(id)?.cwd;
          if (cwd) {
            void chatFiles
              .noteStart(id, cwd)
              .catch((err: unknown) => onError(err, `files: start of ${id}`));
          }
        },
        // Files in a chat: a file an edit call is about to change is snapshotted first.
        onMessage: (id, cwd, m) => {
          chatFiles.noteLive(id, cwd, m);
          threadsRef.current?.noteMessage(id, m);
        },
        onNeedsYou: (id, at) => opened.raiseSortAt(id, at),
        // Ruling R29: running background tasks put a chat under Running, idle or not.
        onRunningTasks: (id) => emitChat({ event: 'sessions.changed', data: { sessionIds: [id] } }),
        // v1.3 B: usage limits, and the scheduled send whose turn this was.
        onRateLimit: (id, info) => trackerFor(id).observeEvent(id, info),
        onAccount: (info, id) =>
          trackerFor(id).noteAccount({
            ...accountOf(info),
            ...(id && isCodexSession(id) ? { runtime: 'codex' as const } : {}),
          }),
        onLimitError: (id) => trackerFor(id).noteRefusal(id),
        onAssistantMessage: (id, message) => trackerFor(id).observeReply(id, message),
        onTurnResult: (id, { stopped, own, worked }) => {
          const usage = trackerFor(id);
          const refused = usage.turnEnded(id);
          // Now, not after: this turn's end may restart the process.
          const loginFailed = sessionHost.get(id)?.failedOnLogin === true;
          chatLoops.turnEnded(id, {
            own,
            worked: worked && !refused,
            refused: refused && usage.byUsageLimit(id),
            loginFailed,
          });
          // After the session has finished handling this result.
          setImmediate(() => scheduledRef.current?.turnEnded(id, refused, stopped));
        },
        loops: chatLoops,
        // The header's context bar for a chat no process runs (after a restart, say).
        onContextWindow: (id, model, tokens) => opened.setContextWindow(id, model, tokens),
        // Which tag each sent image is: the transcript does not keep it.
        sentImages: {
          set: (id, uuid, numbers) => opened.setImageNumbers(id, uuid, numbers),
          get: (uuid) => opened.imageNumbers(uuid),
        },
        // Queued messages Claude never read go back in front of the chat's draft (its key
        // is the id), their images with them, renumbered past the draft's own.
        onReturned: (id, messages) => {
          const draft = opened.getDraft(id) ?? { text: '', images: [] };
          const next = draftWithReturned(draft, messages);
          if (next.text !== draft.text || next.images.length !== draft.images.length) {
            opened.setDraft(id, next.text, next.images, clock());
          }
        },
      });
      host = sessionHost;
      /**
       * Protocol 14: the short-lived Claude process every sign-in runs on (a
       * chat's own may be reclaimed or restarted meanwhile). It gets no prompt
       * and lives outside the session host and the registry; its id stays
       * Threadgarden's own (left out of external chats) until a little after it
       * closed, when any transcript it left is deleted.
       */
      const startLoginHelper = async (): Promise<AgentSession> => {
        await whenLocated();
        const found = claude.current;
        if (!found || !('path' in found)) {
          throw new Error('Claude Code is not available on this machine.');
        }
        const id = randomUUID();
        loginHelperIds.add(id);
        let session: AgentSession;
        try {
          session = adapter.start({
            cwd: os.homedir(),
            sessionId: id,
            env: sessionEnvOf(),
            claudePath: found.path,
            permissionMode: 'default',
            canUseTool: async () => ({
              behavior: 'deny',
              message: 'This process only signs in to Claude.',
            }),
          });
        } catch (err) {
          loginHelperIds.delete(id);
          throw err;
        }
        const close = session.close.bind(session);
        let closed = false;
        session.close = () => {
          close();
          if (closed) return;
          closed = true;
          setTimeout(() => {
            loginHelperIds.delete(id);
            void removeTranscript(path.join(claudeDir, 'projects'), id);
          }, LOGIN_HELPER_LINGER_MS).unref();
        };
        return session;
      };
      const runLogout = (): Promise<void> => {
        const run = claudeCliRunner({
          claude: async () => {
            await whenLocated();
            return claude.current ?? { detail: 'Claude Code has not been located yet.' };
          },
          env: sessionEnvOf,
        });
        return run(os.homedir(), ['auth', 'logout']);
      };
      const claudeLogin = new ClaudeLogin({
        account: () => usageTracker.storedAccount() ?? null,
        noteAccount: (account) => usageTracker.noteAccount(account),
        startHelper: startLoginHelper,
        restartChats: (after) => sessionHost.restartAfterLoginChange(after),
        logout: opts.claudeLogout ?? (() => runLogout()),
        forgetAccount: () => usageTracker.forgetAccount(),
        // The API-key-only build; Threadgarden's API key setting, or a key or a
        // provider in the chats' environment.
        refusal: () =>
          opts.apiKeyOnly === true
            ? 'This build of Threadgarden uses an API key only, so it has no Claude sign-in.'
            : envRefusal(sessionEnvOf()),
        emit: (state) => {
          broadcastRef.fn({ event: 'claude.account', data: state });
          if (state.account && !state.expired) topics?.signedIn();
        },
        ...(opts.sessionTimers ? { timers: opts.sessionTimers } : {}),
        onError,
      });
      loginRef.current = claudeLogin;
      const disposeCodexLogin = adapter.codexLoginEnv
        ? registerCodexLoginHandlers(router, {
            env: () => adapter.codexLoginEnv!(),
            changed: () => {
              codexUsageTracker.forgetAccount();
              adapter.configure?.(opened.getSettings());
              sessionHost.restartCodexAfterLogin();
            },
          })
        : undefined;
      // v1.3 B: the meter keeps up by itself, from a running chat's usage reading.
      usageTracker.autoRefresh(() => sessionHost.usageReader());
      codexUsageTracker.autoRefresh(() => sessionHost.usageReader('codex'));

      // Chats moved here live in Threadgarden's own store. Every history read
      // of a session (index, chat view, resume) goes through `historyOf`.
      const chatStore = new ChatStore(opened, (id) => {
        void index.refresh([id]).catch((err: unknown) => log.error(`refresh: ${String(err)}`));
      });
      const historyOf = (id: string) => chatStore.historyOf(id);
      historyRef.of = historyOf;
      filesDeps = {
        // The folder of a chat this machine knows by any route.
        cwdOf: async (id) => {
          // Files, Git and Processes share this lookup. An archived thread's
          // recorded path can now belong to a different worktree.
          await threadsRef.current?.requireFolderOf(id);
          const live = sessionHost.get(id)?.cwd;
          if (live) return live;
          const history = historyOf(id);
          if (history.dir) return history.dir;
          const row = opened.getSession(id);
          if (row) return row.cwd;
          const moved = opened.getMovedChat(id);
          if (moved) return moved.cwd;
          const info = await adapter.getSessionInfo(id, history).catch(() => undefined);
          return info ? (info.cwd ?? null) : undefined;
        },
        chatFiles,
        watches: fileWatches,
        definitions,
        ...(wsl ? { host: 'wsl' as const } : {}),
        ...(opts.filesTrash ? { trash: opts.filesTrash } : {}),
      };
      /** A turn of the chat runs right now: Threadgarden's own, or one the poller sees. */
      const turnRuns = (id: string): boolean => {
        const s = sessionHost.get(id);
        if (s?.live) return s.status === 'working' || s.status === 'unknown';
        const e = (opts.externals?.() ?? poller?.snapshot() ?? []).find((x) => x.sessionId === id);
        return e !== undefined && ['working', 'unknown'].includes(externalStatus(e));
      };
      const index = new Indexer(
        adapter,
        opened,
        (e) => {
          if (e.event === 'sessions.changed' || e.event === 'projects.changed') {
            catalogRef.current?.invalidate();
          }
          if (e.event === 'sessions.changed') {
            try {
              bucketsRef.onExternals();
            } catch (err) {
              log.error(`auto-unarchive: ${errorText(err)}`);
            }
            // A chat whose history is gone (deleted) has nothing left to continue.
            for (const id of (e.data as { sessionIds: string[] }).sessionIds) {
              if (sessionHost.get(id)?.live || opened.getSession(id)) continue;
              resumesRef.current?.forget(id);
              chatLoops.end(id);
              threadsRef.current?.forget(id);
            }
          }
          if (e.event === 'sessions.changed') topics?.changed();
          if (e.event === 'index.progress') indexing = e.data as typeof indexing;
          broadcastChats(e);
        },
        {
          onError: (err, ctx) => log.error(`indexer ${JSON.stringify(ctx)}: ${String(err)}`),
          onHistoryRead: (id, messages) => trackerFor(id).observeHistory(id, messages),
          // A turn in progress appends to its transcript all the time: index it
          // once the turn is over, not on every watcher event (the chat view
          // reads the SDK, never the index).
          deferWhile: (id) => {
            const s = sessionHost.get(id);
            return s !== undefined && s.live && s.status !== 'idle';
          },
          // A reply still streaming is no handoff: the chat stays at its last message.
          running: turnRuns,
          historyOf,
          threadProject: (id, cwd) => threadsRef.current?.projectOf(id, cwd),
          subagentRevisions: async (id) =>
            historyOf(id).sessionStore
              ? chatStore.subagentRevisions(id)
              : subagentRevisions(path.join(claudeDir, 'projects'), id),
          // An away copy that lived here in the store stays indexed: `chat.open` shows it.
          storeBacked: () => [
            ...chatStore.here().map((c) => c.sessionId),
            ...chatStore.awayInStore(),
          ],
        },
      );
      indexer = index;
      /** Chat events go to clients; a turn that ended lets deferred indexing run. */
      const emitChat = (e: EventMsg): void => {
        if (threadsRef.current?.isQuiet(e)) return;
        // Projects sort by their chats' `sortAt`, which a user message or a
        // handoff raises (both come with one of these); throttled.
        if (e.event === 'sessions.changed' || e.event === 'chat.status') {
          projectOrderRef.current?.notify();
        }
        broadcastChats(e);
        if (e.event === 'chat.status') {
          const { sessionId, status } = e.data as { sessionId: string; status: ChatStatus };
          threadsRef.current?.statusChanged(sessionId, status);
          if (isCodexSession(sessionId) && ['idle', 'failed', 'paused'].includes(status)) {
            setImmediate(() => {
              void index
                .refresh([sessionId])
                .catch((error: unknown) => onError(error, 'index Codex chat'));
            });
          }
          if (sendsStarted)
            setImmediate(() => scheduledRef.current?.statusChanged(sessionId, status));
          // A turn started or ended: a blocked shutdown's notice no longer holds.
          setImmediate(() => {
            try {
              shutdown?.activity();
            } catch (err) {
              log.error(`power: ${errorText(err)}`);
            }
          });
        }
        if (e.event !== 'chat.status' && e.event !== 'sessions.changed') return;
        // After the host has finished the transition that emitted this.
        setImmediate(() => {
          void index
            .resumeDeferred()
            .catch((err: unknown) => log.error(`deferred index: ${errorText(err)}`));
        });
      };
      const cat = new Catalog({
        db: opened,
        live: live() ?? sessionHost,
        externals: opts.externals ?? (() => poller?.snapshot() ?? []),
        folderExists: (p) => folders.exists(p),
        isAway: (id) => chatStore.isAway(id),
        threadProject: (id, cwd) => threadsRef.current?.projectOf(id, cwd)?.projectId,
        threads: {
          any: () => threadsRef.current?.lists.any() ?? false,
          known: (ids) => threadsRef.current?.lists.known(ids) ?? [],
        },
      });
      catalogRef.current = cat;
      const routing = new RoutingSettingsCheck();
      /** How a small-model query of Threadgarden's own runs: exactly when a Claude chat could start. */
      const smallModelRun = () => {
        const c = claude.current;
        if ((opts.apiKeyOnly === true && apiKey === null) || !c || !('path' in c)) return undefined;
        return { claudePath: c.path, env: sessionEnvOf() };
      };
      const formatter = new YapFormatter(
        adapter,
        clock,
        (codex) => (codex ? { claudePath: '', env: sessionEnvOf() } : smallModelRun()),
        (cwd) => routing.check(routingSettingsPaths(claudeDir, cwd)),
      );
      yap = formatter;
      const chatTitles: ChatTitles = new ChatTitles({
        db: opened,
        adapter,
        enabled: () => opened.getSettings().autoTitles,
        // Exactly when a chat could start (`API_KEY_REQUIRED`, `CLAUDE_MISSING`).
        run: (id) => {
          if (isCodexSession(id)) return { claudePath: '', env: sessionEnvOf() };
          return smallModelRun();
        },
        conversation: (id) => chatHandlers.conversation(id),
        // Ruling R33: never around the provider the user's settings choose.
        routedElsewhere: (cwd) => routing.check(routingSettingsPaths(claudeDir, cwd)),
        titleChanged: (id) => cat.titleChanged(id),
        emit: broadcastChats,
        debug: (m) => log.debug(m),
        now: clock,
      });
      titles = chatTitles;
      titlesRef.current = chatTitles;
      // Analytics by topic: off until the user turns it on.
      const chatTopics: ChatTopics = new ChatTopics({
        db: opened,
        adapter,
        run: smallModelRun,
        noClaude: () =>
          (opts.apiKeyOnly === true && apiKey === null) ||
          (claude.current !== undefined && !('path' in claude.current)),
        signedOut: () => loginRef.current?.state().expired === true,
        limitUntil: () => usageTracker.smallModelLimitUntil(),
        opening: (id) => chatHandlers.opening(id, TOPIC_OPENING),
        running: turnRuns,
        indexing: () => indexing.done < indexing.total,
        routedElsewhere: (cwd) =>
          routing.check(
            cwd === null
              ? [path.join(claudeDir, 'settings.json')]
              : routingSettingsPaths(claudeDir, cwd),
          ),
        cwd: os.homedir(),
        debug: (m) => log.debug(m),
        now: clock,
      });
      topics = chatTopics;
      const bucketList = new Buckets({
        db: opened,
        catalog: cat,
        emit: broadcastChats,
        now: clock,
        onChanged: (ids, bucket) => {
          if (bucket === 'archived') {
            for (const id of ids) {
              releaseFiles(id);
              chatLoops.end(id);
            }
          }
          // Put away: it doesn't come back by itself at a limit's reset.
          if (bucket !== 'active') for (const id of ids) resumesRef.current?.off(id);
          if (bucket === 'archived') threadsRef.current?.archived(ids);
        },
        threads: {
          rows: () => threadsRef.current?.buckets.rows() ?? [],
          isActive: (id) => threadsRef.current?.buckets.isActive(id) ?? false,
          stoppedWithoutChat: (id) => threadsRef.current?.buckets.stoppedWithoutChat(id) ?? false,
          end: (ids) => threadsRef.current?.buckets.end(ids),
        },
      });
      buckets = bucketList;
      const externalsNow = opts.externals ?? (() => poller?.snapshot() ?? []);
      const sortExternals = externalSortTimes((id, at) => opened.raiseSortAt(id, at), clock);
      bucketsRef.onExternals = () => {
        const entries = externalsNow();
        // `external.changed` follows (lists refetch on it); projects re-sort here.
        if (sortExternals(entries)) projectOrderRef.current?.notify();
        bucketList.unarchiveRunning(entries);
      };
      projectOrder = new ProjectOrderNotifier({
        changed: () => cat.projectOrderChanged(),
        emit: projectsChanged,
        timers: opts.sessionTimers ?? realTimers,
        now: clock,
        onError,
      });
      projectOrderRef.current = projectOrder;
      registerHistoryHandlers(router, {
        db: opened,
        catalog: cat,
        emit: emitChat,
        quickSearch: createQuickSearch(opened, cat),
        buckets: bucketList,
        icons: new ProjectIcons({
          onError,
          ...(opts.projectIconSearch ? { find: opts.projectIconSearch } : {}),
        }),
        folderExists: (p) => folders.exists(p),
        topics: chatTopics,
        onSettingsChanged: (patch) => {
          if (patch.claudePath !== undefined && opts.locateClaude) relocate();
          if (patch.codexPath !== undefined || patch.codexHome !== undefined) {
            disposeCodexLogin?.();
            adapter.configure?.(opened.getSettings());
            startSync?.();
          }
          if (patch.autoResume !== undefined) resumesRef.current?.settingChanged();
          if (patch.chatThreads === true) threadsRef.current?.turnedOn();
          if (patch.chatThreads === false) threadsRef.current?.turnedOff();
          if (patch.chatThreadsAtOnce !== undefined) threadsRef.current?.coordinator.limitChanged();
        },
      });
      handoffs.start();
      // Claude's sign-in is known once a turn failed on it; Codex's only by starting Codex.
      const signInProblem = (runtime: 'claude' | 'codex'): string | undefined =>
        runtime === 'claude' && loginRef.current?.state().expired
          ? `Claude Code isn't signed in on ${machineOf(opened).name}. Sign in, then continue.`
          : undefined;
      const chatHandlers: ChatHandlers = registerChatHandlers(router, {
        onHistoryRead: (id, messages) => trackerFor(id).observeHistory(id, messages),
        // Ended or moved: no files of it stay watched.
        onReleased: (id) => releaseFiles(id),
        // The idle partner has no status change of its own to wake the schedulers.
        onTeamReleased: () => {
          setImmediate(() => {
            scheduledRef.current?.check();
            chatLoops.check();
          });
        },
        autoResume: {
          off: (id) => resumesRef.current?.off(id),
          whileWriting: (id, send) => resumesRef.current?.whileWriting(id, send) ?? send(),
        },
        endLoop: (id) => chatLoops.end(id),
        hasLoop: (id) => chatLoops.has(id),
        hasScheduledSend: (id) =>
          scheduledRef.current?.list(id).some((send) => !send.auto && send.state !== 'failed') ??
          false,
        handoffs,
        signInProblem,
        ownerWrites: (id) => threadsRef.current?.ownerWrites(id) ?? (() => {}),
        alongWith: (id) => threadsRef.current?.along(id),
        modeChosen: (id) => threadsRef.current?.modeChosen(id),
        ownerStopped: (id) => threadsRef.current?.ownerStopped(id),
        refuseThreads: (id) => threadsRef.current?.refuse(id),
        requireThreadFolder: async (id, cwd) => threadsRef.current?.requireFolderOf(id, cwd),
        transferLocks: moveLocks,
        host: sessionHost,
        adapter,
        db: opened,
        catalog: cat,
        claude: () => claude.current,
        located: whenLocated,
        apiKeyMissing: () => opts.apiKeyOnly === true && apiKey === null,
        resumeCheck,
        historyOf,
        awayTo: (id) => chatStore.awayTo(id),
        isMoving: (id) => moveLocks.isLocked(id),
        indexNow: (ids) => index.refresh(ids),
        ...(opts.historyCacheChars === undefined
          ? {}
          : { historyCacheChars: opts.historyCacheChars }),
        emit: (e) => emitChat(e),
        onError,
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        yap: (p) => formatter.format(p),
        yapSave: async (p) => {
          const saved = await saveYapNotes(p, clock(), claudeDir, opened.getSettings().codexHome);
          fileIndex.invalidate(p.cwd);
          return saved;
        },
        titles: chatTitles,
      });
      chatHandlersRef.current = chatHandlers;
      registerShellHandlers(router, {
        host: sessionHost,
        resumedOrLive: chatHandlers.resumedOrLive,
        activate: chatHandlers.activate,
        isMoving: (id) => moveLocks.isLocked(id),
        awayTo: (id) => chatStore.awayTo(id),
      });
      mcpRef.current = registerMcpHandlers(router, {
        host: sessionHost,
        files: opts.mcpFiles ?? diskProjectFiles,
        config:
          opts.mcpConfig ??
          cliMcpConfig({
            claude: async () => {
              await whenLocated();
              return claude.current ?? { detail: 'Claude Code has not been located yet.' };
            },
            env: sessionEnvOf,
          }),
        restart: (id) => sessionHost.restartWhenIdle(id),
        emit: (e) => emitChat(e),
        onError,
      });
      const projectTools = opts.projectTools ?? systemTools;
      /** Where the owner's chats ran: a thread's folder is no place for anything else. */
      const recentCwds = () =>
        opened
          .recentCwds()
          .map((r) => r.cwd)
          .filter((cwd) => !threadsRef.current?.isThreadFolder(cwd));
      maker = new ProjectMaker({
        tools: projectTools,
        store: { get: (k) => opened.getUiState(k), set: (k, v) => opened.setUiState(k, v) },
        headless,
        home: os.homedir(),
        recentCwds,
        requireRunnable: chatHandlers.requireRunnable,
      });
      moveHandlers = registerMoveHandlers(router, {
        host: sessionHost,
        db: opened,
        store: chatStore,
        adapter,
        locks: moveLocks,
        catalog: cat,
        recentCwds,
        refuseThreads: (id) => threadsRef.current?.refuse(id),
        index,
        release: (id) => {
          resumesRef.current?.forget(id);
          chatLoops.end(id);
          chatHandlers.release(id);
        },
        changed: (sessionIds) => emitChat({ event: 'sessions.changed', data: { sessionIds } }),
        // A move only asks whether the chat is `blocked`; the idle shortcut is not needed.
        resumeCheck: (id) => resumeCheck(id, { shortcut: false }),
        machineName: () => machineOf(opened).name,
        claudeConfigDir: claudeDir,
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        ...(opts.moveMaxBytes === undefined ? {} : { maxBytes: opts.moveMaxBytes }),
        ...(opts.moveGit ? { git: opts.moveGit } : {}),
        ...(opts.folderStat ? { folderExists: opts.folderStat } : {}),
        target: { tools: projectTools, createIn: () => maker!.createIn(), headless },
      });
      registerProjectHandlers(router, {
        maker,
        tools: projectTools,
        home: os.homedir(),
      });
      const scheduledSends = new ScheduledSends({
        raw: opened.raw,
        now: clock,
        timers: opts.sessionTimers ?? realTimers,
        emit: (e) => {
          broadcastRef.fn(e);
          if (e.event === 'scheduled.changed') threadsRef.current?.resumesChanged();
        },
        send: async (sessionId, text, images, wanted, by) => {
          requireScheduledAgent(sessionId);
          const own = by === 'hand' ? { byOwner: true as const } : {};
          await chatHandlers.send({ sessionId, text, images, wanted, ...own });
          if (by === 'auto') threadsRef.current?.autoResumed(sessionId);
          chatLoops.handedOver(sessionId, text);
        },
        auto: () => resumesRef.current,
        needsYou: (id) => sessionHost.get(id)?.status === 'needsYou',
        busy: (id) => {
          // A chat being moved, or moved away, keeps its sends pending: they move with it.
          if (moveLocks.isLocked(id) || chatStore.isAway(id) || chatHandlers.teamRunning(id))
            return true;
          const s = sessionHost.get(id);
          return s !== undefined && s.live && IN_TURN.has(s.status);
        },
        limitResetAt: (id) => trackerFor(id).limitResetAt(),
        exists: (id) => sessionHost.get(id) !== undefined || cat.summary(id) !== undefined,
        describe: (id) => {
          const d = describeChat(id);
          return { title: d.title ?? UNTITLED_TITLE, projectName: d.projectName ?? '' };
        },
        noteLate: (id, _dueAt, auto) =>
          sessionHost.get(id)?.note('info', auto ? LATE_RESUME_NOTE : LATE_NOTE),
        onError,
      });
      scheduled = scheduledSends;
      scheduledRef.current = scheduledSends;
      const autoResumes = new AutoResumes({
        raw: opened.raw,
        now: clock,
        enabled: () => opened.getSettings().autoResume,
        parked: (id) => inactiveAgent(id) || opened.metaOf(id).bucket !== 'active',
        usage: trackerFor,
        announce: () => {
          // Either one's announcement carries both accounts.
          usageTracker.announce();
        },
        lane: (id) => (isCodexSession(id) ? 'codex' : 'claude'),
        sends: () => scheduledSends,
        loops: chatLoops,
      });
      resumes = autoResumes;
      resumesRef.current = autoResumes;
      let looking: Promise<string[] | null> | undefined;
      /** Several threads archived together share one look. */
      const externalFolders = (): Promise<string[] | null> => {
        looking ??= lookOutside().finally(() => (looking = undefined));
        return looking;
      };
      const lookOutside = async (): Promise<string[] | null> => {
        let list = opts.externals?.();
        if (!list) {
          if (!poller) return [];
          const hadCodex = poller.providerAvailable('codex');
          const now = await poller.look();
          // A source that works on this machine but not now tells nothing.
          if (externalUsable() && !now.available.claude) return null;
          if (hadCodex && !now.available.codex) return null;
          list = now.list;
        }
        return list.flatMap((e) => {
          const runs = e.pid === undefined ? IN_TURN.has(externalStatus(e)) : isAlive(e.pid);
          return runs ? [e.cwd] : [];
        });
      };
      const threadWiring = new ThreadWiring({
        raw: opened.raw,
        vcs: sharedVcs,
        root: path.join(dataDir, 'worktrees'),
        host: sessionHost,
        chats: chatHandlers,
        settings: () => opened.getSettings(),
        signInProblem,
        isShared: (id) => opened.agentPair(id) !== undefined,
        isElsewhere: (id) => moveLocks.isLocked(id) || chatStore.isAway(id),
        autoResume: autoResumes,
        projectOf: (cwd) => cat.projectIdOfCwd(cwd),
        bucketOf: (id) => opened.metaOf(id).bucket,
        existing: (ids) => cat.summaries(ids).map((s) => s.sessionId),
        buckets: bucketList,
        hasOpenFiles: (id) => fileWatches.openPaths(id).length > 0,
        hasSchedule: (id) =>
          chatLoops.has(id) || scheduledSends.list(id).some((send) => send.state !== 'failed'),
        db: opened,
        processFolders: () =>
          (processes?.all() ?? []).flatMap((r) => (r.state === 'ended' ? [] : [r.runFolder])),
        externalFolders,
        timers: opts.sessionTimers ?? realTimers,
        changed: (ids) => emitChat({ event: 'sessions.changed', data: { sessionIds: ids } }),
        onError,
        now: clock,
      });
      // Before a client or a scheduled send can start a chat.
      threadWiring.cutOff();
      threads = threadWiring;
      threadsRef.current = threadWiring;
      registerChatThreadHandlers(router, threadWiring);
      registerClaudeLoginHandlers(router, { login: claudeLogin });
      registerUsageHandlers(router, {
        requireScheduledAgent,
        usage: usageTracker,
        scheduled: scheduledSends,
        resumes: autoResumes,
        reader: () => sessionHost.usageReader(),
        ...(adapter.requireCodex
          ? { codexUsage: codexUsageTracker, codexReader: () => sessionHost.usageReader('codex') }
          : {}),
      });
      watcher = watchProjects(
        path.join(claudeDir, 'projects'),
        (ids) =>
          void index.refresh(ids).catch((err: unknown) => log.error(`refresh: ${String(err)}`)),
        {
          onError: (err) => log.error(`watcher: ${String(err)}`),
          onFolder: () =>
            void index
              .pruneVanished((id) => !isCodexSession(id))
              .catch((err: unknown) => log.error(`prune: ${String(err)}`)),
        },
      );
      const claudeWatcher = watcher;
      let pollingHistory = false;
      const codexTimer = adapter.listPolledSessions
        ? setInterval(() => {
            if (pollingHistory || closing) return;
            pollingHistory = true;
            void index
              .refreshSource(() => adapter.listPolledSessions!(), isCodexSession)
              .catch((error: unknown) => log.error(`Codex history refresh: ${String(error)}`))
              .finally(() => {
                pollingHistory = false;
              });
          }, 30_000)
        : undefined;
      codexTimer?.unref();
      watcher = {
        close: () => {
          fileWatches.close();
          claudeWatcher?.close();
          claudeLogin.dispose();
          disposeCodexLogin?.();
          handoffs.dispose();
          clearInterval(codexTimer);
          codexUsageTracker.dispose();
          adapter.dispose?.();
        },
      };
      // One sync at a time; one asked for during a sync (a setting changed
      // where Claude or Codex keeps its history) runs again after it.
      startSync = serialRunner(async () => {
        if (closing) return;
        await index
          .fullSync()
          // A sync is when folders are known to be worth checking again (v1.1 §4).
          .then(() =>
            closing ? undefined : folders.refresh(opened.listProjects().map((p) => p.path)),
          )
          .catch((err: unknown) => log.error(`full sync: ${String(err)}`));
        if (!closing) topics?.start();
      });
    }

    registerFileHandlers(router, {
      index: fileIndex,
      ...(filesDeps ? { files: filesDeps } : {}),
    });
    if (filesDeps) {
      const chatFolders = filesDeps;
      closeVcs = registerVcsHandlers(router, {
        vcs: sharedVcs,
        tools: opts.projectTools ?? systemTools,
        cwdOf: (id) => chatFolders.cwdOf(id),
        emit: (e) => broadcastRef.fn(e),
        ...(chatFolders.host ? { host: chatFolders.host } : {}),
        ...(chatFolders.trash ? { trash: chatFolders.trash } : {}),
        onError: (err) => log.warn(`git watch: ${errorText(err)}`),
      }).close;
      if (processes) {
        registerProcessHandlers(router, {
          manager: processes,
          cwdOf: (id) => chatFolders.cwdOf(id),
        });
      }
    }
    registerExternalHandlers(router, {
      canResumeAutomatically: async (id) => (await host?.canResumeAutomatically(id)) ?? false,
      onError: (err, context) => log.error(`${context}: ${errorText(err)}`),
      ...(poller ? { poller } : {}),
      ...(run ? { run } : {}),
      located: whenLocated,
      externalUsable,
      lastModifiedOf: (id) => db?.getSession(id)?.lastModified,
      claude: () => claude.current,
      indexing: () => indexing,
      resumeCommand: async (id) => opts.adapter?.resumeCommand?.(id),
      ...(opts.adapter?.requireCodex ? { requireCodex: () => opts.adapter!.requireCodex!() } : {}),
      ...(opts.adapter?.codexInfo ? { codexInfo: () => opts.adapter!.codexInfo!() } : {}),
      now: clock,
    });

    router.register(
      'auth.setApiKey',
      async (p) => {
        apiKey = p.key === null || p.key.trim() === '' ? null : p.key.trim();
        return {};
      },
      { localOnly: true },
    );
    router.register('work.stopAll', async () => {
      resumes?.offAll();
      loops?.endAll();
      threads?.stopAllWork();
      return { stopped: host?.stopAll() ?? 0 };
    });

    server = await startWsServer({
      token,
      router,
      ...(opts.port === undefined ? {} : { port: opts.port }),
      ...(relay ? { relay } : {}),
      onClientCountChange: (n) => {
        localClients = n;
        statsSampler.setActive(localClients + remoteClients > 0);
        lastActive = clock();
      },
      onError: (err) => log.error(`ws server: ${errorText(err)}`),
    });
    if (listen) {
      const wanted = wantedAddresses();
      if (wanted.length === 0) {
        log.warn('no private network address yet: not listening for devices until one appears');
      }
      await moveRemote(wanted);
    }
    const local = server;
    broadcastRef.fn = (e) => {
      local.broadcast(e);
      remote?.broadcast(e);
    };
    startedAt = clock();
    await writeOwnDiscovery(local.port);
    // Clients can connect now; `claude` is found in the background (§8 cold start).
    if (!claude.current && opts.locateClaude) void relocate();
  } catch (err) {
    // Before the database: their runs' ends are recorded in it.
    await step('machine stats', () => statsSampler.stop());
    await step('machine history', () => record?.close());
    await step('processes', () => processes?.close());
    await step('away', () => away?.close());
    await step('moves', () => moveHandlers?.close());
    await step('poller', () => poller?.stop());
    await step('watcher', () => watcher?.close());
    await step('indexer', () => indexer?.stop());
    await step('remote server', () => remote?.close());
    await step('relay', () => relay?.close());
    await step('power', async () => {
      await shutdown?.close();
      power?.close();
    });
    await step('server', () => server?.close());
    await step('files', () => closeFiles?.());
    await step('git', () => closeVcs?.());
    await step('database', () => db?.close());
    await step('lock', () => lock.release());
    throw err;
  }
  const wsServer = server;
  const liveCount = opts.liveCount ?? (() => host?.liveCount() ?? 0);
  // Chats that were live when the service last stopped show as interrupted (§4.2).
  host?.recoverAfterRestart();
  /** Ends the holds whose time ran out (v1.2); a failure is logged, never fatal. */
  const sweepHolds = (): void => {
    try {
      buckets?.sweepHolds();
    } catch (err) {
      log.error(`hold timer: ${errorText(err)}`);
    }
  };
  // Holds that ran out while the service was not running end now.
  sweepHolds();
  host?.start();
  /** Scheduled sends that are due go out (v1.3 B); a failure is logged, never fatal. */
  const checkScheduled = (start = false): void => {
    try {
      if (start) {
        sendsStarted = true;
        resumes?.start();
        scheduled?.start();
      } else scheduled?.check();
    } catch (err) {
      log.error(`scheduled sends: ${errorText(err)}`);
    }
  };
  /** Loops are carried on; a failure is logged, never fatal. */
  const checkLoops = (start = false): void => {
    try {
      if (start) loops?.start();
      // A machine going down has had its chats closed: none comes back for its loop.
      else if (shutdown?.status().phase !== 'shuttingDown') loops?.tick();
    } catch (err) {
      log.error(`loops: ${errorText(err)}`);
    }
  };
  // Sends due while the service was not running go out now (marked late).
  checkScheduled(true);
  // After them: which chats a usage limit holds, and what continues those, is known now.
  checkLoops(true);
  // Messages left waiting for an away machine: tried now, and its start begins again.
  away?.start();
  startSync?.();
  poller?.start();

  /** Waits for work that uses the database to stop, but not forever. */
  const stopped = async (work: Promise<void> | undefined): Promise<void> => {
    if (!work) return;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, DB_WORK_STOP_MS);
        timeout.unref?.();
      }),
    ]);
    clearTimeout(timeout);
  };

  /** The address check soon after start (see `FAST_FOLLOW_MS`); none once it has ended. */
  let fastFollow: NodeJS.Timeout | undefined;
  const stopFastFollow = (): void => {
    if (fastFollow === undefined) return;
    clearTimer(fastFollow);
    fastFollow = undefined;
  };
  /** (Re)starts the address check every `FAST_FOLLOW_MS` for `FAST_FOLLOW_FOR_MS`. */
  function startFastFollow(): void {
    if (!listen) return;
    stopFastFollow();
    const until = clock() + FAST_FOLLOW_FOR_MS;
    fastFollow = setTimer(() => {
      if (clock() >= until) stopFastFollow();
      else followAddresses();
    }, FAST_FOLLOW_MS);
    fastFollow.unref?.();
  }

  /**
   * Stops everything. Every step runs even if an earlier one throws, and the
   * lock release, the log flush and the closed callbacks (the process exit)
   * always follow: a half-closed service must never keep the data dir locked.
   * Why it stops, and that it got to the end, go in the log: a death that
   * leaves neither line was not a shutdown.
   */
  const close = (reason: string): Promise<void> => {
    closing ??= (async () => {
      log.info(`stopping: ${reason}`);
      try {
        clearTimer(timer);
        stopFastFollow();
        await step('machine stats', () => statsSampler.stop());
        await step('machine history', () => record?.close());
        await step('scheduled sends', () => scheduled?.dispose());
        await step('loops', () => loops?.dispose());
        // While what the threads said last can still be read, and before the database closes.
        await step('threads', () => threads?.close());
        // Its links close, and the rows going out wait for the next run.
        await step('away', () => away?.close());
        await step('moves', () => moveHandlers?.close());
        await step('usage', () => usage?.dispose());
        // Every process tree ends, recorded as stopped by restart.
        await step('processes', () => processes?.close());
        // Live sessions end with the process; the registry still lists them,
        // so the next start shows them as interrupted (§4.2).
        await step('sessions', () => host?.dispose());
        yap?.dispose();
        await step('titles', () => titles?.dispose());
        await step('topics', () => topics?.dispose());
        await step('project order', () => projectOrder?.dispose());
        await step('poller', () => poller?.stop());
        await step('watcher', () => watcher?.close());
        // No index write may race the database close below.
        await step('indexer', () => stopped(indexer?.stop()));
        // After a move in progress, so the listener it may start is closed too.
        await step('remote server', async () => {
          await following;
          await remote?.close();
        });
        await step('relay', () => relay?.close());
        await step('power', async () => {
          await shutdown?.close();
          power?.close();
        });
        await step('server', () => wsServer.close());
        // Before the database: a git run left going would hold a chat's folder (Windows).
        await step('files', () => closeFiles?.());
        await step('git', () => closeVcs?.());
        // No request can start one now; a clone left running would outlive the service.
        await step('clone jobs', () => maker?.close());
        await step('discovery', () => removeDiscovery(dataDir));
        // A folder half removed would neither work nor be removed later.
        await step('thread folders', () => stopped(threads?.foldersSettled()));
        // The chats' processes outlive this: a report none of them has read by now waits again.
        await step('unread messages', () => host?.returnAutomatic());
        await step('database', () => db?.close());
      } finally {
        await step('lock', () => lock.release());
        log.info('stopped');
        await step('log', () => log.flush());
        for (const cb of closedCallbacks) await step('closed callback', cb);
      }
    })();
    return closing;
  };

  /** Scheduled sends waiting to go out keep the service running (v1.3 B). */
  const sendsPending = (): boolean => {
    try {
      return (scheduled?.pendingCount() ?? 0) > 0;
    } catch (err) {
      log.error(`scheduled sends: ${errorText(err)}`);
      return true; // when unsure, stay: exiting would miss a send
    }
  };
  /** Messages waiting for an away machine keep the service running (protocol 11). */
  const awayWaiting = (): boolean => {
    try {
      return away?.waiting() ?? false;
    } catch (err) {
      log.error(`away: ${errorText(err)}`);
      return true; // when unsure, stay: exiting would leave a message behind
    }
  };
  // A headless service belongs to its machine: it never exits on its own. Nor
  // does a desktop's while Let my phone connect is on (the phone may come any time).
  let lastIdleTick = clock();
  const timer = setTimer(() => {
    const at = clock();
    const resumed = at - lastIdleTick > RESUME_GAP_MS;
    lastIdleTick = at;
    sweepHolds();
    checkScheduled();
    // A usage limit's reset that stays unknown is not waited for without end.
    threads?.resumesChanged();
    checkLoops();
    followAddresses();
    if (resumed && !closing) startFastFollow();
    try {
      powerMachine?.notify();
    } catch (err) {
      log.error(`idle tracking: ${errorText(err)}`);
    }
    // Idle long enough, with a power switch set up: shut the machine down.
    if (!closing) {
      shutdown?.idleTick().catch((err: unknown) => log.error(`idle shutdown: ${errorText(err)}`));
    }
    if (
      liveCount() > 0 ||
      localClients + remoteClients > 0 ||
      sendsPending() ||
      loops?.waiting() === true ||
      awayWaiting() ||
      // A dev server runs on with the window closed, until it's stopped.
      (processes?.runningCount() ?? 0) > 0
    ) {
      lastActive = clock();
    } else if (!headless && !phoneAccessOn && clock() - lastActive >= IDLE_EXIT_MS) {
      void close('idle for 30 minutes');
    }
  }, IDLE_CHECK_MS);
  timer.unref?.();
  // Soon after start, and after a resume from sleep, the addresses are read every few seconds.
  startFastFollow();

  // Quit Threadgarden completely (§4.2): stop all work, then the service.
  router.register(
    'service.shutdown',
    async (p) => {
      // A restart or an update comes back for them; quitting doesn't.
      if (p.quit === true) {
        resumes?.offAll();
        loops?.endAll();
      }
      threads?.cutOff();
      host?.stopAll();
      setImmediate(() => void close('a local client asked it to shut down (service.shutdown)'));
      return {};
    },
    { localOnly: true },
  );

  // The window's own errors: its webview keeps no log, so they are kept here.
  router.register(
    'ui.error',
    async (p) => {
      log.error(`ui (${p.where}): ${p.message}${p.stack ? `\n${p.stack}` : ''}`);
      return {};
    },
    { localOnly: true },
  );

  if (opts.installSignalHandlers ?? true) {
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.once(sig, () => void close(`received ${sig}`));
    }
  }

  // Last: nothing may be left that could fail once an update has been called done.
  startupFinished = true;
  reconcileOnce();
  log.info(`service started on 127.0.0.1:${wsServer.port} (pid ${process.pid})`);
  return {
    port: wsServer.port,
    token,
    router,
    moveLocks,
    forgetMoves: async () => moveHandlers?.forgetAll(),
    ...(host ? { host } : {}),
    ...(usage ? { usage } : {}),
    ...(scheduled ? { scheduled } : {}),
    get remote() {
      return remote ? { addresses: [...remote.addresses], port: remote.port } : undefined;
    },
    broadcast: (e) => broadcastRef.fn(e),
    close: () => close('closed by its host'),
    onClosed: (cb) => void closedCallbacks.push(cb),
  };
};
