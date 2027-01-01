/**
 * Mock Threadgarden service for UI development and Playwright
 * (`pnpm --filter @threadgarden/service mock`): the real service (`startService`)
 * over a synthetic history (`generateCorpus`) and a scripted fake Claude Code.
 *
 * Script, per user message:
 * - every reply streams a few sentences with partial (`stream_event`) messages;
 * - a message containing "perm" asks for permission to run a Bash command;
 * - "ask" asks an AskUserQuestion question; "plan" asks to approve a plan
 *   (ExitPlanMode);
 * - "agent" runs an Explore subagent on `haiku` (an Agent tool call and its
 *   task) that reports progress, spawns a nested subagent whose model is
 *   streamed, and completes after about 3 s;
 * - "tasks" makes a plan with Claude Code's task tools (TaskCreate,
 *   TaskUpdate) and works through it over a few seconds, for the Tasks
 *   side panel;
 * - "server" starts a background shell task ("npm run dev") that keeps
 *   running until it is stopped with `chat.stopTask` (or the chat ends);
 * - "limit" reaches the (mock) account's usage limit for `MOCK_LIMIT_MS`
 *   (2 min): that turn and every turn until the reset is refused, like the
 *   CLI does (a rejected `rate_limit_event`, an assistant message with the
 *   `rate_limit` error, an error result), so "Send when the limit resets"
 *   and "Continues at …" can be tried. `mock.limitReset` (local callers only)
 *   resets it at once; what waits for the reset keeps its time.
 *
 * Usage (v1.3 B): every turn reports the mock account's 5-hour window in a
 * `rate_limit_event` (a little more used each turn, a warning from 80 %), and
 * sessions answer the experimental usage reading with 5-hour, 7-day and
 * per-model windows. The service starts with that usage already known, so the
 * usage meter shows at once.
 *
 * How loaded the machine is (RAM, CPU, disk) is made up too (`mock-load.ts`),
 * never read from the computer the mock runs on. So is its record of the last
 * 24 hours, which it starts with.
 *
 * A new chat is named after its first turn (v1.2 C1): the fake small model
 * answers about half a second later with "Mock: " and the first words of the
 * first message. Once "Group by topic" is pressed in Analytics, it sorts the
 * chats too, as fast: the same chat always gets the same topic, some topics
 * many more chats than others.
 *
 * Everything lives in temporary directories (Threadgarden data dir and a fixture
 * `CLAUDE_CONFIG_DIR`), removed on exit. The mock's fake Claude Code writes a
 * placeholder transcript per chat into that fixture, like the real CLI, so the
 * watcher and indexer pick new chats up. On start it prints the discovery
 * record (port, token, …) as one JSON line on stdout. `THREADGARDEN_MOCK_PORT` and
 * `THREADGARDEN_MOCK_TOKEN` (or `--port` / `--token`) fix the port and token.
 *
 * Remote machines (v1.4): `--remote [--remote-port <port>] --pairing-code
 * <code>` starts a second machine to pair with instead: headless, named
 * "Ubuntu", with a history of its own (20 chats in the project `tg-cli`), its
 * device listener on 127.0.0.1 (default port 47380) and `<code>` kept live as
 * its pairing code. Loopback is for tests only: the real service listens on
 * private addresses only (`bin.ts` never sets the addresses), ledger Ruling R4.
 *
 * Power control (v1.4, plan 4): `--fake-tasmota [--fake-tasmota-port <port>]`
 * also starts a fake Tasmota Zigbee bridge on 127.0.0.1 (password
 * `FAKE_TASMOTA_PASSWORD`) with one plug, `MockPlug`, drawing 47 W, and prints
 * the fake's own address (`127.0.0.1:<port>`) on stderr. It is meant for
 * `--remote` (a headless machine, which offers power control). The mock never
 * powers anything off: its shutdown sequence ends in `mockPoweroff`.
 *
 * Moving a chat (protocol 9): the mock's folders are not on disk, so no real
 * git runs for a move. A folder named after one of the mocks' projects
 * (`proj-N`, `tg-cli`) is a clean clone of it on `main`, wherever it is (the
 * folder a chat moved to as well, as if Claude had cloned it); any other
 * folder is not a git repo. No folder is made for a chat moved here (every
 * folder counts as existing). The
 * remote's Create in is `<temp>/projects`, so a chat moved there goes to
 * `<temp>/projects/<repo>`. Like the SDK, a chat resumed from Threadgarden's
 * store records its turns in that store only. Threadgarden's first note in
 * a moved chat gets the plain reply (its words would trigger "ask"). The
 * mock-only method `mock.forgetMoves` (local callers only; no real service
 * has it) forgets every move, so a spec that failed mid-move leaves no chat
 * moved away for the specs after it.
 *
 * Updating (protocol 10): both mocks pretend to update, never touching systemd
 * or GitHub. `update.latest` answers `THREADGARDEN_MOCK_LATEST` (default
 * 0.99.0). `update.start` goes through the stages about 300 ms apart
 * (`THREADGARDEN_MOCK_UPDATE_STEP_MS` changes it), then pretends to restart:
 * the devices' sockets drop, later `hello`s report the new
 * version and `update.status` is `done`. The mock-only methods (local callers
 * only) `mock.failNextUpdate {reason}` (the next update fails with it) and
 * `mock.setBusy {count}` (the chats an update would stop) steer it, and
 * `mock.resetUpdate` puts it back to its start. The
 * `update` capability is offered on every OS.
 *
 * A machine that's away (away machine spec): the remote mock's mock-only
 * methods (local callers only) `mock.goAway` (it is switched off: its devices'
 * sockets drop, no device gets in, as a PC without power never answers, and
 * its plug `MockPlug` is off, 0 W) and `mock.comeBack` (on again at once).
 * Its plug switched on through the fake Tasmota while it's away, as
 * Threadgarden does to deliver a message, brings it back about 2 s later
 * (`MOCK_BOOT_MS`). The main mock has neither method.
 *
 * The phone (`MOCK_PHONE=1`, or `--phone`): the main mock answers like the
 * phone's core, for the UI built with `VITE_THREADGARDEN_PHONE=1`. Its `hello`
 * names an empty machine as the core does (`linux`, not headless, no home, no
 * capabilities), it has no chats, projects, external sessions or usage of its
 * own, and `system.status` finds no Claude Code. It refuses (`METHOD_NOT_FOUND`)
 * what the core refuses, read from the core's contract table
 * (`packages/protocol/test/fixtures/core-answers/methods.json`), so it follows
 * the core as it learns more. With `--pair-port <port>
 * --pairing-code <code>` it pairs as "Phone" with the remote mock whose device
 * listener is on 127.0.0.1:`<port>`, once that one answers, and holds its
 * token, as the core does: the UI never unlocks it. The port has no default,
 * so the mock never tries a real machine's.
 *
 * MCP servers in the chat (protocol 12): every Claude chat has fake servers in
 * every state: `github` (Connected), `mock-notion` (a claude.ai connector, Needs
 * sign-in), `mock-oauth` (http, Needs sign-in), `context7` (Failed: timeout),
 * `mock-slow` (Connecting…) and `mock-off` (Off). Chats in `proj-0` (and the
 * remote's `tg-cli`) also have `mock-etoro` in `.mcp.json`, unlisted until
 * approved (in-memory files); approving reconnects it, so it reads Connecting…
 * and then Connected. Signing in gives a link to the mock's own port; as in
 * Claude Code, a finished sign-in only saves the token and the server stays
 * Needs sign-in until `reconnect` (Connecting…, then Connected). On This PC's
 * mock the sign-in finishes about 500 ms after the link; on the remote mock it
 * waits for `submitCallback` with an address containing `code=` (anything else
 * is refused: `Missing authorization code`). The mock-only method
 * `mock.mcpReset` (local callers only) puts every chat's servers and the
 * approvals back to the start.
 *
 * Adding and removing servers (`mcp.add` / `mcp.remove`): `MockMcpConfig` stands in for Claude
 * Code's CLI, with its texts. An added server shows in the chat at once (`user` in every chat,
 * `local` and `project` in that folder): http is Needs sign-in, stdio is Connected. A removed one
 * is gone at once too, for `github` (user), `mock-off` (local) and `mock-etoro` (project) as well;
 * the chat's process restarts between turns and a new one reads the same list. `mock.mcpReset`
 * forgets every add and remove.
 *
 * `!` commands (protocol 13): both mocks run them in a fake terminal
 * (`mock-pty.ts`) scripted by the command: `sudo …` asks for a password
 * (never echoed), then `Do you want to continue? [Y/n]`, then draws a coloured
 * progress bar for about 1.5 s (`n` aborts, exit 1); `sleep N` waits N s;
 * `ignore-int` ignores Ctrl-C; `flood` writes 3 MB of numbered lines; `exit N`
 * exits N; `ls` prints coloured names; `npm run dev` prints `VITE ready` and
 * `➜  Local: http://localhost:5173/`, then runs until Ctrl-C (exit 130);
 * anything else prints `mock: <command>`.
 * The command's entries are appended without a turn, and the next reply
 * begins `I can see the output of \`! <command>\`.`
 *
 * Project processes (the `processes` capability): both mocks run them in the
 * same fake terminal, through the real `ProcessManager` (`main.ts` builds it
 * with the PTY above). Stopping one sends Ctrl-C, then ends its "tree"
 * (`mockKillTree`: only the fake process, never a real pid), so `ignore-int`
 * stops too. The sample project's `package.json` (below) has `dev` and
 * `build`, run with npm (no lock file).
 *
 * Files in a chat (protocol 17): This PC's mock (with its 50 projects) makes a
 * real sample project in its temp dir at start, `<temp>/work/proj-47`, and
 * every chat of `proj-47` runs there (the project keeps its name). Its shape
 * is in `sample-project.ts`: a small TypeScript project (`src/greet.ts`,
 * `src/util/math.ts`, …), `notes/windows.txt` in CRLF, `assets/logo.png`,
 * gitignored `dist/` and `debug.log`, a git repo with one commit and
 * `src/greet.ts` changed since. `session-47` ("Summary 47: …") edited
 * `src/greet.ts`, `src/util/math.ts` and a worktree file; `session-97`
 * ("Summary 97: …") edited `README.md`. Only `src/greet.ts`'s edit is on
 * disk, so only it shows in "Edited in this chat". The mock-only method
 * `mock.sampleProject` (local callers only) answers `{ path, sessionIds }`, and
 * the start line on stdout carries `sampleProject` too.
 *
 * Its temp dir goes when the mock ends, by a signal too (`stopOn`). One that
 * is killed leaves it; the next mock to start, and the e2e run's end, remove
 * the dirs of mocks that have ended (`owned-temp.ts`).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  CLAUDE_LOGIN_CAPABILITY,
  CLAUDE_LOGIN_ERRORS,
  UPDATE_ERRORS,
  UpdateFailureSchema,
  VERSION_PATTERN,
  type ClaudeAccount,
  type GitState,
  type McpScope,
  type McpServerConfig,
  type UpdateFailure,
  type UpdateStage,
  type UpdateStartResult,
  type UpdateStatus,
} from '@threadgarden/protocol';
import { z } from 'zod';
import pkg from '../../package.json' with { type: 'json' };
import { callThreadTool } from '../chat/thread-tools.js';
import { hasReportHeader } from '../coordinator/report.js';
import { TOPIC_SYSTEM_PROMPT, TOPICS } from '../chat/topics.js';
import { readDiscovery } from '../discovery.js';
import { findProjectIcon } from '../history/project-icons.js';
import {
  PAIRING_ALPHABET,
  isWellFormedPairingCode,
  normalisePairingCode,
} from '../machine/devices.js';
import { startService, type ServiceHandle } from '../main.js';
import type { McpConfig } from '../mcp/config.js';
import type { McpProjectFiles } from '../mcp/project-files.js';
import { CREATE_IN_KEY } from '../projects/maker.js';
import { mockDay, mockLoad, mockMemoryLimiter, type MockMachine } from './mock-load.js';
import { mockKillTree, mockPty } from './mock-pty.js';
import { MOCK_DIR_PREFIX, makeOwnedDir, removeOwnedDir, sweepOwnedDirs } from './owned-temp.js';
import { startFakeTasmota, type FakeDevice, type FakeTasmota } from './fake-tasmota.js';
import type { MoveGit } from '../server/handlers/move.js';
import { ServiceError } from '../server/router.js';
import type { Updater } from '../update/updater.js';
import { REMOTE_PORT } from '../server/remote-server.js';
import type {
  McpControls,
  McpServerStatus,
  OneShotOptions,
  PermissionResult,
  PermissionUpdate,
  SDKMessage,
  SDKUserMessage,
  SessionMessage,
  SlashCommand,
  StartOptions,
} from '../sdk/adapter.js';
import { CODEX_COMMANDS } from '../sdk/codex-commands.js';
import { openDb } from '../history/db.js';
import { DB_FILE } from '../migrate-data-dir.js';
import { generateCorpus } from './corpus.js';
import { SAMPLE_PROJECT_INDEX, sampleEdits, writeSampleProject } from './sample-project.js';
import { FakeAdapter, FakeSession } from './fake-adapter.js';

const MOCK_VERSION = '0.0.0-mock';
/** The model named on the scripted replies (v1.3 analytics). */
const MOCK_MODEL = 'claude-sonnet-4-5';
/** The synthetic history spans this many days before the mock's start (v1.3 analytics). */
const HISTORY_DAYS = 150;
const DELTA_MS = 40;
/** The "agent" subagent reports progress this often, `AGENT_STEPS.length` times (~3 s). */
const AGENT_STEP_MS = 600;
const AGENT_STEPS = [
  { tool: 'Glob', summary: 'Listing the project files' },
  { tool: 'Read', summary: 'Reading package.json' },
  { tool: 'Grep', summary: 'Searching for the entry points' },
  { tool: 'Read', summary: 'Reading the service entry point' },
  { tool: 'Read', summary: 'Reading the desktop app layout' },
];
const DEV_SERVER_COMMAND = 'npm run dev';
/** How long "limit" keeps the mock account refused. */
export const MOCK_LIMIT_MS = 2 * 60_000;
/** The mock account's 5-hour window resets this long after the service starts. */
const MOCK_WINDOW_MS = 3 * 3_600_000 + 12 * 60_000;
/** 5-hour utilization (a fraction, like the CLI's events) at start, and added per turn. */
const MOCK_USAGE_START = 0.42;
const MOCK_USAGE_STEP = 0.03;
/** When the mock account's weekly windows reset: fixed for the run, so its readings stay one window. */
const MOCK_WEEKLY_RESET = Math.floor((Date.now() + 4 * 24 * 3_600_000) / 1000) * 1000;
/**
 * The mock account's weekly use so far (hours ago, whole percent), so the Usage
 * dialog's graph has a curve: steady days, then a busier last few hours.
 */
const MOCK_WEEKLY_READINGS: [number, number][] = [
  [70, 1],
  [66, 3],
  [62, 5],
  [58, 8],
  [46, 9],
  [42, 11],
  [38, 14],
  [22, 15],
  [18, 17],
  [14, 20],
  // Watched for the last few hours (a reading at least hourly), so "Last 3 h" predicts.
  [4.5, 20],
  [3.5, 20],
  [2.5, 21],
  [1.5, 22],
  [0.5, 23],
];

/** The mock account's weekly window with its readings (the tracker reads it at start). */
const seedWeeklyUsage = (db: DatabaseSync): void => {
  const now = Date.now();
  const history = MOCK_WEEKLY_READINGS.map(([hours, utilization]) => ({
    at: Math.round(now - hours * 3_600_000),
    utilization,
  }));
  const window = {
    key: 'seven_day',
    utilization: 23,
    resetsAt: MOCK_WEEKLY_RESET,
    observedAt: now,
    source: 'usage',
    history,
  };
  db.prepare('INSERT INTO usage_limits (key, json, observed_at) VALUES (?, ?, ?)').run(
    'seven_day',
    JSON.stringify(window),
    now,
  );
};

/** The machine's record of its last 24 hours. */
const seedLastDay = (db: DatabaseSync, load: MockMachine): void => {
  const insert = db.prepare(
    'INSERT INTO machine_history (minute, ram, cpu, disk) VALUES (?, ?, ?, ?)',
  );
  db.exec('BEGIN');
  for (const { minute, ram, cpu, disk } of mockDay(load)) insert.run(minute, ram, cpu, disk);
  db.exec('COMMIT');
};

/** Fills the database before the service starts, as one that ran all week would have. */
const seedDb = async (dataDir: string, load: MockMachine): Promise<void> => {
  await mkdir(dataDir, { recursive: true });
  const db = openDb(join(dataDir, DB_FILE));
  try {
    seedWeeklyUsage(db.raw);
    seedLastDay(db.raw, load);
  } finally {
    db.close();
  }
};

/** The `--remote` mock (v1.4): a second machine's name, its one project and its history's size. */
export const REMOTE_MACHINE_NAME = 'Ubuntu';
export const REMOTE_PROJECT_PATH = '/home/owner/tg-cli';
const REMOTE_SESSIONS = 20;
/**
 * The fixed pairing code is made live again this often: a spent or
 * expired code is back at once, so a spec can pair again right away.
 */
const PAIRING_REFRESH_MS = 1_000;

/** How Threadgarden's first note in a moved chat starts (desktop `move/note.ts`). */
const THREADGARDEN_NOTE = '[Threadgarden] ';
/** The mocks' projects: the corpus's `proj-N` and the remote's `tg-cli`. */
const MOCK_REPO = /^(proj-\d+|tg-cli)$/;
const mockOrigin = (repo: string): string => `https://github.com/owner/${repo}.git`;

/** The mock project a folder is a clone of (by its name, wherever it is), else null. */
const mockRepoOf = (cwd: string): string | null => {
  const name = posix.basename(cwd.replace(/\\/g, '/'));
  return MOCK_REPO.test(name) ? name : null;
};

/** The git a move reads, faked (see the file comment): no real git runs on the mock's folders. */
const mockMoveGit: MoveGit = {
  state: async (cwd): Promise<GitState> => {
    const repo = mockRepoOf(cwd);
    return repo ? { kind: 'clean', branch: 'main', origin: mockOrigin(repo) } : { kind: 'notRepo' };
  },
  originUrl: async (cwd) => {
    const repo = mockRepoOf(cwd);
    return repo ? mockOrigin(repo) : null;
  },
};

const SENTENCES = [
  'This is the Threadgarden mock service answering.',
  'Replies stream word by word so the UI can show partial output.',
  'Mention "perm", "ask" or "plan" to see a permission request, a question or a plan approval.',
  'Nothing here talks to a real model.',
];

/** The "showcase" turn's reply: some prose and a code block to highlight. */
const SHOWCASE_REPLY = [
  'Here is the **greeting** helper, with a `name` fallback:',
  '',
  '```ts',
  "import { log } from './log';",
  '',
  '// Greets someone by name.',
  'export const greet = (name: string, times = 2): string => {',
  "  const who = name.trim() || 'there';",
  '  log(`greeting ${who}`, { times, loud: true });',
  '  return `Hello, ${who}!`.repeat(times);',
  '};',
  '```',
  '',
  'I will update the file now.',
].join('\n');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (m: Record<string, unknown>): SDKMessage => m as unknown as SDKMessage;

const textOf = (m: SDKUserMessage): string => {
  const content = (m.message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: unknown) =>
      typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text'
        ? String((b as { text?: unknown }).text ?? '')
        : '',
    )
    .join('\n');
};

/** Wraps each of `inline_pastes` where it stands, as CLI 2.1.319 writes it to the transcript. */
const withPastes = (text: string, pastes: readonly string[] = []): string => {
  let out = text;
  let from = 0;
  for (const paste of pastes) {
    const at = out.indexOf(paste, from);
    if (at < 0 || paste.trim() === '') continue;
    const id = randomUUID().slice(0, 4);
    const block = `\n\n<pasted_content id="${id}">\n${paste}\n</pasted_content id="${id}">\n\n`;
    out = out.slice(0, at) + block + out.slice(at + paste.length);
    from = at + block.length;
  }
  return out.endsWith('\n\n') ? out.slice(0, -1) : out;
};

/** The "agent" subagent's nested subagent: its task, its Agent call, its one tool call. */
type NestedAgent = { taskId: string; toolUseId: string; parentToolUseId: string; grepId: string };

/** How long a fake MCP server stays Connecting… before it is Connected. */
const MCP_CONNECT_MS = 500;
/** The `.mcp.json` server the mock's `proj-0` and `tg-cli` chats wait on until it is approved. */
const MOCK_PROJECT_SERVER = 'mock-etoro';

/** Whether `cwd` is a folder whose `.mcp.json` names `mock-etoro` (`proj-0`, `tg-cli`). */
const hasProjectServer = (cwd: string): boolean => {
  const repo = mockRepoOf(cwd);
  return repo === 'proj-0' || repo === 'tg-cli';
};

/** A chat's fake servers at the start, one in every state (see the file comment). */
const startServers = (): Map<string, McpServerStatus> => {
  const server = (
    name: string,
    status: McpServerStatus['status'],
    source: string,
    type: string,
    error?: string,
  ): [string, McpServerStatus] => [
    name,
    {
      name,
      status,
      source,
      scope: source,
      config: { type },
      ...(error === undefined ? {} : { error }),
    } as McpServerStatus,
  ];
  return new Map([
    server('github', 'connected', 'user', 'stdio'),
    server('mock-notion', 'needs-auth', 'claudeai', 'claudeai-proxy'),
    server('mock-oauth', 'needs-auth', 'user', 'http'),
    server('context7', 'failed', 'plugin', 'stdio', 'timeout'),
    server('mock-slow', 'pending', 'user', 'stdio'),
    server('mock-off', 'disabled', 'local', 'stdio'),
  ]);
};

/**
 * The mock's in-memory project files: `mock-etoro` is in `.mcp.json` for
 * `proj-0` and `tg-cli`, and approving it is remembered per folder until
 * `mock.mcpReset`.
 */
class MockMcpFiles implements McpProjectFiles {
  private readonly enabled = new Map<string, Set<string>>();

  async mcpJsonNames(cwd: string): Promise<string[]> {
    return hasProjectServer(cwd) ? [MOCK_PROJECT_SERVER] : [];
  }

  async approve(cwd: string, name: string): Promise<void> {
    this.enabled.set(cwd, (this.enabled.get(cwd) ?? new Set<string>()).add(name));
  }

  reset(): void {
    this.enabled.clear();
  }
}

/** Where the CLI keeps a server of each scope, as a server's `source` says it. */
const SOURCE_OF_SCOPE = { local: 'local', user: 'user', project: 'project' } as const;
/** Claude Code's words for a scope in a refusal (spike results). */
const SCOPE_PLACE = { local: 'local config', user: 'user config', project: '.mcp.json' } as const;
const NOT_FOUND_PLACE = { local: 'local scope', user: 'user scope', project: '.mcp.json' } as const;
const DUPLICATE_ERROR = (name: string, scope: McpScope): string =>
  `MCP server ${name} already exists in ${SCOPE_PLACE[scope]}`;
const NOT_FOUND_ERROR = (name: string, scope: McpScope): string =>
  `No MCP server named "${name}" in ${NOT_FOUND_PLACE[scope]}`;

const SCOPES = ['local', 'user', 'project'] as const;

type MockEntry = { cwd: string; scope: McpScope; name: string };

/**
 * The mock's fake `claude mcp add-json` / `remove`: in memory, until `mock.mcpReset`. Sessions
 * read it, so a chat's new process sees the same servers as the old one.
 */
class MockMcpConfig implements McpConfig {
  private added: (MockEntry & { type: 'http' | 'stdio' })[] = [];
  private hidden: MockEntry[] = [];

  /** Whether an entry of `scope` is seen from `cwd`: `user` by every chat, the rest by its folder. */
  private seen(e: MockEntry, cwd: string, scope: McpScope): boolean {
    return e.scope === scope && (scope === 'user' || e.cwd === cwd);
  }

  /** Fixed servers of `scope` that the chat in `cwd` has, not removed. */
  private fixedNames(cwd: string, scope: McpScope): string[] {
    const names = [...startServers().values()]
      .filter((s) => s.source === SOURCE_OF_SCOPE[scope])
      .map((s) => s.name);
    if (scope === 'project' && hasProjectServer(cwd)) names.push(MOCK_PROJECT_SERVER);
    return names.filter((n) => !this.isHidden(cwd, scope, n));
  }

  isHidden(cwd: string, scope: McpScope, name: string): boolean {
    return this.hidden.some((h) => this.seen(h, cwd, scope) && h.name === name);
  }

  /** Servers added for the chat in `cwd`, as Claude Code lists them. */
  addedFor(cwd: string): McpServerStatus[] {
    return this.added
      .filter((a) => this.seen(a, cwd, a.scope))
      .map(
        (a) =>
          ({
            name: a.name,
            status: a.type === 'http' ? 'needs-auth' : 'connected',
            source: SOURCE_OF_SCOPE[a.scope],
            scope: SOURCE_OF_SCOPE[a.scope],
            config: { type: a.type },
          }) as McpServerStatus,
      );
  }

  async add(o: {
    cwd: string;
    scope: McpScope;
    name: string;
    config: McpServerConfig;
  }): Promise<void> {
    const taken =
      this.fixedNames(o.cwd, o.scope).includes(o.name) ||
      this.added.some((a) => this.seen(a, o.cwd, o.scope) && a.name === o.name);
    if (taken) throw new Error(DUPLICATE_ERROR(o.name, o.scope));
    this.hidden = this.hidden.filter((h) => !(this.seen(h, o.cwd, o.scope) && h.name === o.name));
    this.added.push({ cwd: o.cwd, scope: o.scope, name: o.name, type: o.config.type });
  }

  async remove(o: { cwd: string; scope: McpScope; name: string }): Promise<void> {
    const i = this.added.findIndex((a) => this.seen(a, o.cwd, o.scope) && a.name === o.name);
    if (i >= 0) this.added.splice(i, 1);
    else if (this.fixedNames(o.cwd, o.scope).includes(o.name)) {
      this.hidden.push({ cwd: o.cwd, scope: o.scope, name: o.name });
    } else throw new Error(NOT_FOUND_ERROR(o.name, o.scope));
  }

  reset(): void {
    this.added = [];
    this.hidden = [];
  }
}

/** The skills every mock chat has: some of no plugin, some of two plugins. */
const SKILLS: SlashCommand[] = [
  {
    name: 'changelog',
    description:
      'Writes the changelog entry for what changed since the last release, in the style of the entries already there. Use before cutting a release.',
    argumentHint: '<version>',
  },
  {
    name: 'dataviz',
    description: 'Charts and dashboards that read as one system, in light and dark.',
    argumentHint: '',
    builtin: true,
  },
  {
    name: 'simplify',
    description: 'Review the changed code for reuse and simplification, then apply the fixes.',
    argumentHint: '[path]',
    builtin: true,
  },
  {
    name: 'office:pdf',
    description:
      '(Office files) Read, merge, split and fill in PDF files. Use whenever a PDF is the input or the output.',
    argumentHint: '',
  },
  {
    name: 'office:spreadsheet',
    description: '(Office files) Open, edit and chart spreadsheets and CSV files.',
    argumentHint: '',
  },
  {
    name: 'workflow:systematic-debugging',
    description:
      '(workflow) Use when meeting any bug, test failure or unexpected behaviour, before proposing a fix.',
    argumentHint: '',
  },
  {
    name: 'workflow:writing-plans',
    description: '(workflow) Use when you have a spec for a task of several steps.',
    argumentHint: '',
  },
];

const teamModels = (): FakeSession['models'] => [
  {
    value: 'codex:mock',
    displayName: 'Codex Mock',
    description: 'Default',
    isDefault: true,
    supportedEffortLevels: ['low', 'high'],
  },
  {
    value: 'codex:fast',
    displayName: 'Codex Fast',
    description: 'Fast',
    supportedEffortLevels: ['low', 'high'],
  },
];

/** A fake session that answers every message with the script above. */
class ScriptedSession extends FakeSession {
  /** This chat's fake MCP servers, by name (`mock-etoro` joins once reconnected). */
  private servers = startServers();
  /** Servers whose sign-in finished (token saved); they still need a reconnect. */
  private readonly tokens = new Set<string>();
  /** Servers whose token was forgotten while connected: the next reconnect finds no sign-in. */
  private readonly forgotten = new Set<string>();
  private readonly mcpTimers = new Set<ReturnType<typeof setTimeout>>();

  /** Names in `servers` that came from `MockMcpConfig` (added through `mcp.add`). */
  private readonly addedNames = new Set<string>();

  /** Brings `servers` in line with the mock's added and removed servers (see `MockMcpConfig`). */
  private sync(): void {
    const cwd = this.options.cwd ?? '';
    const config = this.adapter.mcpConfig;
    const added = config.addedFor(cwd);
    for (const [name, server] of [...this.servers]) {
      const scope = SCOPES.find((sc) => SOURCE_OF_SCOPE[sc] === server.source);
      const gone = this.addedNames.has(name)
        ? !added.some((a) => a.name === name)
        : scope !== undefined && config.isHidden(cwd, scope, name);
      if (gone) {
        this.servers.delete(name);
        this.addedNames.delete(name);
      }
    }
    for (const a of added) {
      if (this.servers.has(a.name)) continue;
      this.servers.set(a.name, a);
      this.addedNames.add(a.name);
    }
  }

  override readonly mcp: McpControls = {
    status: async () => {
      this.sync();
      return [...this.servers.values()].map((s) => ({ ...s }));
    },
    reconnect: async (name) => {
      this.sync();
      // As Claude Code: a server that needs sign-in only comes up once its token is saved.
      if (this.servers.get(name)?.status === 'needs-auth' && !this.tokens.has(name)) return;
      // A connected server whose token was forgotten drops to Needs sign-in on reconnect.
      if (this.forgotten.has(name) && !this.tokens.has(name)) {
        this.setMcp(name, { status: 'needs-auth' });
        return;
      }
      this.connecting(name);
    },
    toggle: async (name, enabled) => {
      this.sync();
      if (!this.servers.has(name)) throw new Error(`No MCP server named ${name}`);
      if (enabled) this.connecting(name);
      else this.setMcp(name, { status: 'disabled' });
    },
    authenticate: async (name) => {
      this.sync();
      const server = this.servers.get(name);
      if (!server) throw new Error(`No MCP server named ${name}`);
      // On This PC's mock the sign-in finishes by itself (the token is saved) but, as in Claude
      // Code, the server stays Needs sign-in until reconnected; the remote's waits for a pasted address.
      if (!this.adapter.remote) this.later(() => this.tokens.add(name));
      return {
        authUrl: `http://127.0.0.1:${this.adapter.port}/mock-oauth?server=${encodeURIComponent(name)}`,
        requiresUserAction: true,
        callbackExpected: true,
        redirectScheme: 'localhost',
        state: randomUUID(),
        callbackPort: 0,
      };
    },
    submitCallback: async (name, url) => {
      this.sync();
      if (!this.servers.has(name)) throw new Error(`No MCP server named ${name}`);
      if (!/[?&]code=/.test(url)) throw new Error('Missing authorization code');
      this.tokens.add(name);
    },
    clearAuth: async (name) => {
      this.sync();
      if (!this.servers.has(name)) throw new Error(`No MCP server named ${name}`);
      // As Claude Code: the token goes, the live connection stays until a reconnect.
      this.tokens.delete(name);
      this.forgotten.add(name);
    },
  };

  /** Back to the start: the servers as they were, `mock-etoro` unlisted again. */
  resetMcp(): void {
    for (const t of this.mcpTimers) clearTimeout(t);
    this.mcpTimers.clear();
    this.servers = startServers();
    this.addedNames.clear();
    this.tokens.clear();
    this.forgotten.clear();
  }

  private later(fn: () => void): void {
    const t = setTimeout(() => {
      this.mcpTimers.delete(t);
      if (!this.closed) fn();
    }, MCP_CONNECT_MS);
    t.unref();
    this.mcpTimers.add(t);
  }

  private setMcp(name: string, patch: Partial<McpServerStatus>): void {
    const server = this.servers.get(name);
    if (!server) return;
    const next = { ...server, ...patch } as McpServerStatus & { error?: string };
    if (patch.status !== 'failed') delete next.error;
    this.servers.set(name, next);
  }

  /** Connecting…, then Connected; `mock-etoro` is listed from the first reconnect. */
  private connecting(name: string): void {
    if (!this.servers.has(name) && name === MOCK_PROJECT_SERVER) {
      this.servers.set(name, {
        name,
        status: 'pending',
        source: 'project',
        scope: 'project',
        config: { type: 'stdio' },
      } as McpServerStatus);
    } else if (this.servers.has(name)) {
      this.setMcp(name, { status: 'pending' });
    } else {
      throw new Error(`No MCP server named ${name}`);
    }
    this.later(() => this.setMcp(name, { status: 'connected' }));
  }

  setEffort?: (effort: string) => Promise<void>;
  private turn: Promise<void> = Promise.resolve();
  private abort = new AbortController();
  /** Running "server" shell tasks: task id → command. */
  private readonly shells = new Map<string, string>();
  /** Running "agent" subagent tasks: task id → its stop signal. */
  private readonly agents = new Map<string, AbortController>();
  /** The first `!` command appended since the last turn, which the next reply mentions. */
  private seen: string | undefined;
  /** Messages sent that no turn has started yet. */
  private readonly waiting = new Set<string>();

  constructor(
    options: StartOptions,
    private readonly adapter: ScriptedAdapter,
  ) {
    super(options);
    if (this.id.startsWith('codex-')) {
      this.setEffort = async (effort) => {
        this.getEffort = async () => effort;
      };
    }
    this.commands = this.id.startsWith('codex-')
      ? [
          ...CODEX_COMMANDS,
          {
            name: 'test-skill',
            description: 'Try a Codex skill',
            argumentHint: '',
            skill: 'test-skill',
          },
        ]
      : [
          { name: 'review', description: 'Review a pull request', argumentHint: '<pr>' },
          { name: 'compact', description: 'Compact the conversation', argumentHint: '' },
          { name: 'init', description: 'Create a CLAUDE.md for this project', argumentHint: '' },
          ...SKILLS,
        ];
    this.models = this.id.startsWith('codex-')
      ? teamModels()
      : [
          {
            value: 'default',
            displayName: 'Default',
            description: 'Recommended model',
            resolvedModel: 'claude-opus-4-1',
          },
          {
            value: 'opus',
            displayName: 'Opus',
            description: 'Most capable',
            resolvedModel: 'claude-opus-4-1',
            supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            value: 'sonnet',
            displayName: 'Sonnet',
            description: 'Fast and capable',
            resolvedModel: 'claude-sonnet-4-5',
            supportedEffortLevels: ['low', 'medium', 'high'],
          },
        ];
    this.account = { subscriptionType: 'max', apiProvider: 'firstParty' };
    this.usage = async () => this.adapter.usageReading();
    setImmediate(() => this.out(this.init()));
  }

  get id(): string {
    return this.options.resume ?? this.options.sessionId ?? 'mock';
  }

  /**
   * Like Claude Code, each message runs after the turns before it, with its
   * `command_lifecycle` frames: queued on arrival, started when its turn
   * begins, completed when it ends; cancelled if taken back or stopped first.
   */
  override send(m: SDKUserMessage): void {
    super.send(m);
    if (m.shouldQuery === false) {
      // An entry for the transcript (a `!` command's): no turn, no lifecycle; Claude sees it next turn.
      this.seen ??= /<bash-input>([\s\S]*?)<\/bash-input>/.exec(textOf(m))?.[1];
      return;
    }
    const uuid = m.uuid;
    if (uuid !== undefined) {
      this.waiting.add(uuid);
      this.lifecycle(uuid, 'queued');
    }
    this.turn = this.turn
      .then(async () => {
        if (uuid !== undefined) {
          if (!this.waiting.delete(uuid)) return; // taken back, or cancelled by Stop
          this.lifecycle(uuid, 'started');
        }
        await this.reply(m);
        if (uuid !== undefined) this.lifecycle(uuid, 'completed');
      })
      .catch(() => {});
  }

  private lifecycle(uuid: string, state: 'queued' | 'started' | 'completed' | 'cancelled'): void {
    this.out(
      msg({
        type: 'command_lifecycle',
        command_uuid: uuid,
        state,
        uuid: randomUUID(),
        session_id: this.id,
      }),
    );
  }

  /** As Claude Code with `cancelQueued`: the messages still queued are cancelled too. */
  override async interrupt(): Promise<void> {
    await super.interrupt();
    for (const uuid of this.waiting) this.lifecycle(uuid, 'cancelled');
    this.waiting.clear();
    this.abort.abort();
  }

  override async cancelQueued(uuid: string): Promise<boolean> {
    await super.cancelQueued(uuid);
    if (!this.waiting.delete(uuid)) return false;
    this.lifecycle(uuid, 'cancelled');
    return true;
  }

  /** Stops a running "agent" or "server" task, like the CLI: killed, then a stopped notification. */
  override async stopTask(taskId: string): Promise<void> {
    await super.stopTask(taskId);
    const agent = this.agents.get(taskId);
    if (agent) {
      agent.abort();
      return;
    }
    const command = this.shells.get(taskId);
    if (command === undefined) throw new Error(`No running task ${taskId}`);
    this.shells.delete(taskId);
    this.out(this.system('task_updated', { task_id: taskId, patch: { status: 'killed' } }));
    this.out(
      this.system('task_notification', {
        task_id: taskId,
        status: 'stopped',
        output_file: '',
        summary: `${command} was stopped`,
      }),
    );
    this.out(this.backgroundTasks());
  }

  /** Emits unless the session was closed meanwhile. */
  private out(m: SDKMessage): void {
    if (!this.closed) this.emit(m);
  }

  private init(): SDKMessage {
    return msg({
      type: 'system',
      subtype: 'init',
      uuid: randomUUID(),
      session_id: this.id,
      model: this.model ?? 'default',
      permissionMode: this.permissionMode ?? 'default',
      claude_code_version: MOCK_VERSION,
      cwd: this.options.cwd,
      // As Claude Code: the task tools only with CLAUDE_CODE_ENABLE_TODO_TOOLS (the
      // "Let Claude keep a to-do list" setting), so the Tasks panel's offer shows.
      tools: [
        'Bash',
        'Read',
        'Edit',
        ...(this.options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS === '1'
          ? ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate']
          : []),
      ],
      mcp_servers: [],
      slash_commands: this.commands.map((c) => c.name),
      apiKeySource: 'none',
      output_style: 'default',
      skills: SKILLS.map((s) => s.name),
      plugins: [],
    });
  }

  private async reply(m: SDKUserMessage): Promise<void> {
    const text = withPastes(textOf(m), m.inline_pastes);
    await this.adapter.record(this, {
      type: 'user',
      uuid: m.uuid ?? randomUUID(),
      message: { role: 'user', content: text },
    });
    if (text.startsWith('/')) {
      // e.g. `/effort high`: no model turn, but a result, as Claude Code 2.1.319 sends one.
      this.out(
        msg({
          type: 'result',
          subtype: 'success',
          uuid: randomUUID(),
          session_id: this.id,
          is_error: false,
          duration_ms: 0,
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          num_turns: 0,
          result: '',
        }),
      );
      return;
    }
    this.abort = new AbortController();
    const started = Date.now();
    const seenNote = this.seen === undefined ? '' : `I can see the output of \`! ${this.seen}\`. `;
    this.seen = undefined;
    // Threadgarden's first note in a moved chat gets the plain reply: it says "stop and ask".
    const lower = text.startsWith(THREADGARDEN_NOTE) ? '' : text.toLowerCase();
    if (this.id === LOGIN_FAILING_CHAT && this.adapter.login.expired) {
      await this.loginFailedTurn(started);
      return;
    }
    if (lower.includes('limit')) this.adapter.reachLimit();
    if (this.adapter.limited()) {
      await this.refusedTurn(started);
      return;
    }
    this.out(this.adapter.rateLimitEvent(this.id));
    if (text.includes('Plan only. Inspect read-only') && text.includes('[/Threadgarden team]'))
      await this.say('@split {"claude":["src/a.ts"],"codex":["tests/a.ts"]}');
    else if (text.includes('Shared /goal.') && text.includes('[/Threadgarden team]'))
      await this.say('Checked the shared goal.\n@complete');
    else if (text.includes('[/Threadgarden team]'))
      await this.say(
        this.id.startsWith('codex-')
          ? 'Codex completed its team turn.'
          : 'Claude completed its team turn.',
      );
    // Real approval, scheduling and worktrees. A report can itself mention "ask".
    else if (lower === 'thread demo' && this.options.threadgarden) {
      const result = await callThreadTool(
        this.options.threadgarden,
        'propose_threads',
        {
          threads: [
            { title: 'Review docs', task: 'Write the demo release notes.', agent: 'claude' },
            { title: 'Check parser', task: 'Ask how to revise the parser.', agent: 'codex' },
            {
              title: 'Queued work for the parser and the remaining integration test cases',
              task: 'Review the parser tests.',
              agent: 'claude',
            },
          ],
        },
        this.abort.signal,
      );
      await this.say(result.isError ? result.content[0]!.text : 'Thread plan accepted.');
    } else if (hasReportHeader(text)) await this.say('Thread reports received.');
    else if (
      this.options.threadgarden?.isThread &&
      text.startsWith('Write the demo release notes.')
    ) {
      await writeFile(join(this.options.cwd, 'release.txt'), 'Demo release notes.\n', {
        flag: 'wx',
      });
      await this.say('Drafted the release notes.');
    } else if (
      this.options.threadgarden?.isThread &&
      text.startsWith('Ask how to revise the parser.')
    )
      await this.questionTurn();
    // Before "ask", which "tasks" contains.
    else if (lower.includes('tasks')) await this.tasksTurn();
    else if (lower.includes('perm')) await this.permissionTurn();
    else if (lower.includes('ask')) await this.questionTurn();
    else if (lower.includes('plan')) await this.planTurn();
    else if (lower.includes('agent')) await this.agentTurn();
    else if (lower.includes('server')) await this.serverTurn();
    else if (lower.includes('showcase')) await this.showcaseTurn();
    else await this.say(`${seenNote}${SENTENCES.slice(0, 3).join(' ')}`);
    const interrupted = this.abort.signal.aborted;
    this.out(
      msg({
        type: 'result',
        subtype: interrupted ? 'error_during_execution' : 'success',
        uuid: randomUUID(),
        session_id: this.id,
        is_error: interrupted,
        duration_ms: Date.now() - started,
        total_cost_usd: 0.0123,
        usage: {},
        modelUsage: { [this.model ?? 'default']: { contextWindow: 200_000 } },
        num_turns: 1,
        result: '',
      }),
    );
    // As the SDK: a prediction only for a session started with `promptSuggestions`.
    if (!interrupted && this.options.promptSuggestions === true && lower.includes('suggest')) {
      this.out(
        msg({
          type: 'prompt_suggestion',
          uuid: randomUUID(),
          session_id: this.id,
          suggestion: 'Run the tests and fix any failures',
        }),
      );
    }
  }

  /** A turn Claude Code refuses because its sign-in expired; the real login-failure path takes it from here. */
  private async loginFailedTurn(started: number): Promise<void> {
    await sleep(DELTA_MS * 3);
    const message = {
      id: `msg_${randomUUID()}`,
      role: 'assistant',
      content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
    };
    this.out(
      msg({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: this.id,
        parent_tool_use_id: null,
        error: 'authentication_failed',
        message,
      }),
    );
    this.out(
      msg({
        type: 'result',
        subtype: 'success',
        uuid: randomUUID(),
        session_id: this.id,
        is_error: true,
        duration_ms: Date.now() - started,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        num_turns: 1,
        result: message.content[0]!.text,
      }),
    );
  }

  /** A turn the usage limit refuses, as the CLI reports one. */
  private async refusedTurn(started: number): Promise<void> {
    this.out(this.adapter.rateLimitEvent(this.id));
    await sleep(DELTA_MS * 3);
    const reset = new Date(this.adapter.limitedUntil);
    const at = `${String(reset.getHours()).padStart(2, '0')}:${String(reset.getMinutes()).padStart(2, '0')}`;
    const uuid = randomUUID();
    const message = {
      id: `msg_${randomUUID()}`,
      role: 'assistant',
      content: [{ type: 'text', text: `You've hit your usage limit (mock) · resets ${at}` }],
    };
    this.out(
      msg({
        type: 'assistant',
        uuid,
        session_id: this.id,
        parent_tool_use_id: null,
        error: 'rate_limit',
        message,
      }),
    );
    await this.adapter.record(this, { type: 'assistant', uuid, message });
    this.out(
      msg({
        type: 'result',
        subtype: 'success',
        uuid: randomUUID(),
        session_id: this.id,
        is_error: true,
        duration_ms: Date.now() - started,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        num_turns: 1,
        result: message.content[0]!.text,
      }),
    );
  }

  private ask(
    toolName: string,
    input: Record<string, unknown>,
    suggestions: PermissionUpdate[] = [],
  ): Promise<PermissionResult | null> {
    return this.requestPermission(toolName, input, {
      signal: this.abort.signal,
      suggestions,
    });
  }

  private async permissionTurn(): Promise<void> {
    await this.say('I need to look at the files first.');
    const input = { command: 'ls -la', description: 'List files in the project' };
    const r = await this.ask('Bash', input, [
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }],
        behavior: 'allow',
        destination: 'localSettings',
      },
    ]);
    if (r?.behavior !== 'allow') {
      await this.say('Okay, I will not run it.');
      return;
    }
    const toolUseId = this.toolUse('Bash', input);
    await sleep(DELTA_MS * 3);
    this.toolResult(toolUseId, 'README.md\npackage.json\nsrc\n');
    await this.say('There are three entries: README.md, package.json and src.');
  }

  /**
   * A foreground Explore subagent on the `haiku` model (task_started, progress
   * every step, then its end). Its second step spawns a nested subagent (a
   * depth-2 task with `parent_task_id`) whose model is only known from the
   * messages it streams, like a real one without a `model` input.
   */
  private async agentTurn(): Promise<void> {
    await this.say('I will ask a subagent to explore the project.');
    const description = 'Explore the project structure';
    const prompt = 'Map the main parts of this project.';
    const toolUseId = this.toolUse('Agent', {
      description,
      subagent_type: 'Explore',
      model: 'haiku',
      prompt,
    });
    const taskId = `a${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const task = { task_id: taskId, tool_use_id: toolUseId, description, subagent_type: 'Explore' };
    this.out(
      this.system('task_started', {
        ...task,
        task_type: 'local_agent',
        is_backgrounded: false,
        prompt,
        spawn_depth: 1,
      }),
    );
    const stop = new AbortController();
    this.agents.set(taskId, stop);
    const started = Date.now();
    const usage = (steps: number) => ({
      total_tokens: 1800 * steps,
      tool_uses: steps,
      duration_ms: Date.now() - started,
    });
    let nested: NestedAgent | undefined;
    let steps = 0;
    for (const step of AGENT_STEPS) {
      await sleep(AGENT_STEP_MS);
      if (this.abort.signal.aborted || stop.signal.aborted || this.closed) break;
      steps++;
      this.out(
        this.system('task_progress', {
          ...task,
          usage: usage(steps),
          last_tool_name: step.tool,
          summary: step.summary,
        }),
      );
      if (steps === 2) nested = this.nestedAgent(taskId, toolUseId);
    }
    if (nested) this.endNestedAgent(nested, steps === AGENT_STEPS.length);
    this.agents.delete(taskId);
    const done = steps === AGENT_STEPS.length;
    this.out(
      this.system('task_updated', {
        task_id: taskId,
        patch: { status: done ? 'completed' : 'killed', end_time: Date.now() },
      }),
    );
    const summary = done
      ? 'The project has a service, a protocol package and a desktop app.'
      : 'The subagent was stopped.';
    this.out(
      this.system('task_notification', {
        task_id: taskId,
        tool_use_id: toolUseId,
        status: done ? 'completed' : 'stopped',
        output_file: '',
        summary,
        usage: usage(steps),
      }),
    );
    this.toolResult(toolUseId, summary, !done);
    await this.say(done ? `The subagent reports: ${summary}` : 'The subagent did not finish.');
  }

  /** The "agent" subagent's own subagent: its Agent call and first message come from inside the parent. */
  private nestedAgent(parentTaskId: string, parentToolUseId: string): NestedAgent {
    const description = 'Find the entry points';
    const prompt = 'List the entry points of the service and the desktop app.';
    const toolUseId = this.toolUse(
      'Agent',
      { description, subagent_type: 'general-purpose', prompt },
      parentToolUseId,
    );
    const taskId = `a${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    this.out(
      this.system('task_started', {
        task_id: taskId,
        tool_use_id: toolUseId,
        description,
        subagent_type: 'general-purpose',
        task_type: 'local_agent',
        is_backgrounded: false,
        parent_task_id: parentTaskId,
        prompt,
        spawn_depth: 2,
      }),
    );
    const grepId = this.toolUse('Grep', { pattern: 'main' }, toolUseId, 'claude-sonnet-4-5');
    return { taskId, toolUseId, parentToolUseId, grepId };
  }

  private endNestedAgent(n: NestedAgent, done: boolean): void {
    const summary = done ? 'Two entry points: main.ts and the app layout.' : 'Stopped.';
    this.toolResult(n.grepId, 'src/main.ts\napps/desktop/src/routes/+layout.svelte\n', false, {
      parent: n.toolUseId,
    });
    this.out(
      this.system('task_notification', {
        task_id: n.taskId,
        tool_use_id: n.toolUseId,
        status: done ? 'completed' : 'stopped',
        output_file: '',
        summary,
        usage: { total_tokens: 2400, tool_uses: 1, duration_ms: AGENT_STEP_MS * 3 },
      }),
    );
    this.toolResult(n.toolUseId, summary, !done, { parent: n.parentToolUseId });
  }

  /** A background shell ("npm run dev") that runs until `stopTask`. */
  private async serverTurn(): Promise<void> {
    await this.say('Starting the dev server in the background.');
    const toolUseId = this.toolUse('Bash', {
      command: DEV_SERVER_COMMAND,
      description: 'Start the dev server',
      run_in_background: true,
    });
    const taskId = `b${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    this.shells.set(taskId, DEV_SERVER_COMMAND);
    // Like the CLI: a task started in the background joins the level before its task_started.
    this.out(this.backgroundTasks());
    this.out(
      this.system('task_started', {
        task_id: taskId,
        tool_use_id: toolUseId,
        description: DEV_SERVER_COMMAND,
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
    );
    await sleep(DELTA_MS * 3);
    this.toolResult(toolUseId, `Command running in background with ID: ${taskId}`);
    await this.say('The dev server is running at http://localhost:5173.');
  }

  private system(subtype: string, extra: Record<string, unknown>): SDKMessage {
    return msg({ type: 'system', subtype, uuid: randomUUID(), session_id: this.id, ...extra });
  }

  /** The level of running background tasks (`background_tasks_changed`). */
  private backgroundTasks(): SDKMessage {
    return this.system('background_tasks_changed', {
      tasks: [...this.shells].map(([taskId, command]) => ({
        task_id: taskId,
        task_type: 'local_bash',
        description: command,
      })),
    });
  }

  /**
   * Emits an assistant message with one tool call (inside the subagent of
   * `parent` when given, streamed with `model`); returns its tool_use id.
   */
  private toolUse(
    name: string,
    input: Record<string, unknown>,
    parent: string | null = null,
    model?: string,
  ): string {
    const toolUseId = `toolu_${randomUUID()}`;
    this.out(
      msg({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: this.id,
        parent_tool_use_id: parent,
        message: {
          id: `msg_${randomUUID()}`,
          role: 'assistant',
          ...(model === undefined ? {} : { model }),
          content: [{ type: 'tool_use', id: toolUseId, name, input }],
        },
      }),
    );
    return toolUseId;
  }

  private toolResult(
    toolUseId: string,
    content: string,
    isError = false,
    o: { parent?: string } = {},
  ): void {
    this.out(
      msg({
        type: 'user',
        uuid: randomUUID(),
        session_id: this.id,
        parent_tool_use_id: o.parent ?? null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }],
        },
      }),
    );
  }

  private async questionTurn(): Promise<void> {
    const question = 'Which approach should I take?';
    const r = await this.ask('AskUserQuestion', {
      questions: [
        {
          question,
          header: 'Approach',
          multiSelect: false,
          // Previews show beside the options, as in the terminal.
          options: [
            {
              label: 'Small refactor',
              description: 'Keep the structure, tidy the code',
              preview:
                'src/parser/\n├── index.ts      (tidied)\n├── tokens.ts\n└── rules.ts      (tidied)',
            },
            {
              label: 'Rewrite',
              description: 'Start the module again',
              preview:
                'src/parser/\n├── index.ts      (new)\n├── lexer.ts      (new)\n└── grammar.ts    (new)',
            },
          ],
        },
      ],
    });
    if (r?.behavior !== 'allow') {
      await this.say('Okay, I will not ask again.');
      return;
    }
    const answers = (r.updatedInput as { answers?: unknown } | undefined)?.answers;
    await this.say(`Thanks. Your answer: ${JSON.stringify(answers ?? null)}.`);
  }

  private async planTurn(): Promise<void> {
    await this.say('Here is what I would do.');
    const r = await this.ask('ExitPlanMode', {
      plan: '## Plan\n\n1. Read the module\n2. Write the failing test\n3. Fix it\n',
    });
    await this.say(r?.behavior === 'allow' ? 'Plan approved, starting.' : 'I will keep planning.');
  }

  /** The next id `TaskCreate` gives in this chat, as Claude Code numbers a session's tasks. */
  private nextTaskId = 1;

  /** One task tool call and Claude Code's answer to it. */
  private async taskCall(name: string, input: Record<string, unknown>, answer: string) {
    const toolUseId = this.toolUse(name, input);
    await sleep(DELTA_MS * 2);
    this.toolResult(toolUseId, answer);
  }

  /**
   * A plan kept with Claude Code's task tools: five tasks, some waiting on
   * others, worked through one by one about a second apart, the last two
   * left open.
   */
  private async tasksTurn(): Promise<void> {
    await this.say('I will split this into tasks and work through them.');
    const steps = [
      ['Write the spec', 'Writing the spec'],
      ['Fold the task calls', 'Folding the task calls'],
      ['Send the list on chat.open', 'Sending the list on chat.open'],
      ['Render the checklist', 'Rendering the checklist'],
      ['Launch for review', 'Launching for review'],
    ] as const;
    const ids: string[] = [];
    for (const [i, [subject, activeForm]] of steps.entries()) {
      const id = String(this.nextTaskId++);
      ids.push(id);
      await this.taskCall(
        'TaskCreate',
        { subject: `SM${i + 1} ${subject}`, description: `Step ${i + 1} of the plan.`, activeForm },
        `Task #${id} created successfully: SM${i + 1} ${subject}`,
      );
    }
    const [a, b, c, d, e] = ids as [string, string, string, string, string];
    for (const [id, after] of [
      [c, [b]],
      [d, [b]],
      [e, [c, d]],
    ] as const) {
      await this.taskCall(
        'TaskUpdate',
        { taskId: id, addBlockedBy: after },
        `Updated task #${id} blockedBy`,
      );
    }
    for (const id of [a, b, c, d]) {
      if (this.abort.signal.aborted) return;
      await this.taskCall(
        'TaskUpdate',
        { taskId: id, status: 'in_progress' },
        `Updated task #${id} status`,
      );
      await sleep(1200);
      if (id === d) break;
      await this.taskCall(
        'TaskUpdate',
        { taskId: id, status: 'completed' },
        `Updated task #${id} status`,
      );
    }
    await this.say('Three done; SM4 is underway and SM5 waits for it.');
  }

  /** A reply with a code block, then a file edit: what the theme screenshots show. */
  private async showcaseTurn(): Promise<void> {
    await this.say(SHOWCASE_REPLY);
    const input = {
      file_path: '/work/src/greet.ts',
      old_string: "export const greet = (name: string) => 'Hi ' + name;\n",
      new_string: [
        'export const greet = (name: string): string => {',
        "  const who = name.trim() || 'there';",
        '  return `Hello, ${who}!`;',
        '};',
        '',
      ].join('\n'),
    };
    const toolUseId = this.toolUse('Edit', input);
    await sleep(DELTA_MS * 3);
    this.toolResult(toolUseId, 'The file /work/src/greet.ts has been updated.');
    await this.say('Done: greet now trims the name and has a fallback.');
  }

  /** Streams `text` (message_start, a text block, deltas) and then the final message. */
  private async say(text: string): Promise<void> {
    if (this.abort.signal.aborted) return;
    const apiId = `msg_${randomUUID()}`;
    const base = { session_id: this.id, parent_tool_use_id: null };
    const stream = (event: Record<string, unknown>) =>
      this.out(msg({ type: 'stream_event', uuid: randomUUID(), ...base, event }));
    stream({ type: 'message_start', message: { id: apiId } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    let sent = '';
    for (const word of text.split(/(?<= )/)) {
      if (this.abort.signal.aborted || this.closed) break;
      await sleep(DELTA_MS);
      sent += word;
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } });
    }
    stream({ type: 'content_block_stop', index: 0 });
    const uuid = randomUUID();
    const message = {
      id: apiId,
      role: 'assistant',
      model: MOCK_MODEL,
      content: [{ type: 'text', text: sent }],
      usage: { input_tokens: 1200, output_tokens: sent.length, cache_read_input_tokens: 18_000 },
    };
    this.out(msg({ type: 'assistant', uuid, ...base, message }));
    await this.adapter.record(this, { type: 'assistant', uuid, message });
  }
}

/**
 * The chat whose next turn fails on login while the remote mock's sign-in is expired:
 * one no other end-to-end spec chats on (several chat on the remote's `session-19`, and
 * a turn here would leave them a fresh transcript and a reply to trip over).
 */
const LOGIN_FAILING_CHAT = 'session-2';
/** The fake sign-in link, and the one code the fake sign-in accepts. */
const MOCK_SIGN_IN_URL = 'https://claude.ai/oauth/authorize?mock=1';
const MOCK_SIGN_IN_CODE = 'MOCK-CODE';
const MOCK_START_ACCOUNT = { kind: 'login', email: 'mock@example.com', plan: 'max' } as const;
const MOCK_OTHER_ACCOUNT = { kind: 'login', email: 'other@example.com', plan: 'pro' } as const;

/** The listener's way to close the paired devices' sockets (a pretend restart), once it listens. */
class DeviceDrop {
  drop: () => void = () => {};
  readonly expose = (drop: () => void): void => {
    this.drop = drop;
  };
}

/**
 * The mock's fake Claude sign-in (protocol 14), in memory: `MOCK-CODE` signs in as
 * `other@example.com`; the remote mock starts expired (its `session-2` fails on login).
 * `mock.claudeLoginReset` puts it back to its start.
 */
class MockClaudeLogin {
  private state: ClaudeAccount;
  private svc: ServiceHandle | undefined;

  constructor(private readonly startExpired: boolean) {
    this.state = this.start();
  }

  private start(): ClaudeAccount {
    return { account: { ...MOCK_START_ACCOUNT }, expired: this.startExpired, signingIn: false };
  }

  attach(svc: ServiceHandle): void {
    this.svc = svc;
  }

  get expired(): boolean {
    return this.state.expired;
  }

  get(): ClaudeAccount {
    return { ...this.state };
  }

  signIn(): { url: string } {
    this.set({ signingIn: true });
    return { url: MOCK_SIGN_IN_URL };
  }

  /** The signed-in account; a wrong code ends the sign-in (as the real one does) and throws. */
  signInCode(code: string): { account: ClaudeAccount['account'] } {
    if (code.trim() !== MOCK_SIGN_IN_CODE) {
      this.set({ signingIn: false });
      throw new Error('Invalid code');
    }
    this.set({ account: { ...MOCK_OTHER_ACCOUNT }, expired: false, signingIn: false });
    return { account: this.state.account };
  }

  cancel(): void {
    this.set({ signingIn: false });
  }

  signOut(): void {
    this.set({ account: null, expired: false, signingIn: false });
  }

  reset(): void {
    this.state = this.start();
    this.tell();
  }

  private set(patch: Partial<ClaudeAccount>): void {
    this.state = { ...this.state, ...patch };
    this.tell();
  }

  private tell(): void {
    this.svc?.broadcast({ event: 'claude.account', data: this.get() });
  }
}

/** An answer to `topicPrompt`: the topic follows from the chat's name, the set's first ones most often. */
const mockTopics = (prompt: string): string => {
  const { chats } = JSON.parse(prompt) as { chats: { n: number; name: string }[] };
  const topicOf = (name: string): string => {
    let hash = 7;
    for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) % 9973;
    return TOPICS[Math.floor((hash / 9973) ** 2 * TOPICS.length)]!.key;
  };
  return JSON.stringify({ topics: Object.fromEntries(chats.map((c) => [c.n, topicOf(c.name)])) });
};

/** FakeAdapter whose sessions follow the script and leave a history behind. */
class ScriptedAdapter extends FakeAdapter {
  models = async () => (this.requireCodex ? teamModels() : []);
  requireCodex?: () => Promise<void>;
  /** The mock account's 5-hour window (v1.3 B): used fraction and reset time. */
  private fiveHour = MOCK_USAGE_START;
  private windowResets = Date.now() + MOCK_WINDOW_MS;
  /** Until when the mock account is refused ("limit"); 0 when it is not. */
  limitedUntil = 0;

  /** The fake `claude mcp add-json` / `remove`; sessions read it, so a restarted chat agrees. */
  readonly mcpConfig = new MockMcpConfig();

  /** The mock service's port (the fake sign-in link points at it); set once it listens. */
  port = 0;

  constructor(
    private readonly claudeDir: string,
    /** The remote mock: its sign-in waits for a pasted address instead of finishing by itself. */
    readonly remote = false,
  ) {
    super();
    this.login = new MockClaudeLogin(remote);
  }

  /** The fake Claude sign-in; the remote mock's starts expired. */
  readonly login: MockClaudeLogin;

  /** `mock.mcpReset`: every chat's fake servers back to the start. */
  resetMcp(): void {
    this.mcpConfig.reset();
    for (const s of this.started) if (s instanceof ScriptedSession) s.resetMcp();
  }

  limited(): boolean {
    if (this.limitedUntil === 0) return false;
    if (Date.now() < this.limitedUntil) return true;
    this.resetLimit();
    return false;
  }

  /** The limit reset: a fresh window, returned as the CLI would report it. */
  resetLimit(): {
    status: 'allowed';
    rateLimitType: 'five_hour';
    utilization: number;
    resetsAt: number;
  } {
    this.limitedUntil = 0;
    this.fiveHour = 0.05;
    this.windowResets = Date.now() + 5 * 3_600_000;
    return {
      status: 'allowed',
      rateLimitType: 'five_hour',
      utilization: this.fiveHour,
      resetsAt: Math.floor(this.windowResets / 1000),
    };
  }

  reachLimit(): void {
    if (this.limited()) return;
    this.limitedUntil = Date.now() + MOCK_LIMIT_MS;
    this.fiveHour = 1;
  }

  /** The `rate_limit_event` a turn starts with; each allowed turn uses a little more. */
  rateLimitEvent(sessionId: string): SDKMessage {
    const limited = this.limited();
    if (!limited) this.fiveHour = Math.min(0.99, this.fiveHour + MOCK_USAGE_STEP);
    const resetsAt = limited ? this.limitedUntil : this.windowResets;
    return msg({
      type: 'rate_limit_event',
      uuid: randomUUID(),
      session_id: sessionId,
      rate_limit_info: {
        status: limited ? 'rejected' : this.fiveHour >= 0.8 ? 'allowed_warning' : 'allowed',
        rateLimitType: 'five_hour',
        utilization: this.fiveHour,
        // Seconds, like Claude Code 2.1.314.
        resetsAt: Math.floor(resetsAt / 1000),
      },
    });
  }

  /** The experimental usage reading (`SDKControlGetUsageResponse`) of the mock account. */
  usageReading(): unknown {
    this.limited();
    const iso = (t: number) => new Date(Math.floor(t / 1000) * 1000).toISOString();
    const weekly = MOCK_WEEKLY_RESET;
    return {
      session: { total_cost_usd: 0.0123 },
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: {
          utilization: Math.round(this.fiveHour * 100),
          resets_at: iso(this.limitedUntil || this.windowResets),
        },
        seven_day: { utilization: 23, resets_at: iso(weekly) },
        seven_day_opus: { utilization: 8, resets_at: iso(weekly) },
        model_scoped: [{ display_name: 'Fable', utilization: 4, resets_at: iso(weekly) }],
        extra_usage: {
          is_enabled: false,
          monthly_limit: null,
          used_credits: null,
          utilization: null,
        },
      },
      behaviors: null,
    };
  }

  override start(o: StartOptions): FakeSession {
    const s = new ScriptedSession(o, this);
    this.started.push(s);
    return s;
  }

  /** The fake small model: a title (v1.2 C1) of "Mock: " and the message's first four words, or topics. */
  override async oneShot(o: OneShotOptions): Promise<string> {
    this.oneShots.push(o);
    await new Promise((r) => setTimeout(r, 500));
    if (o.systemPrompt.startsWith('Yap mode')) return 'Mock output: ' + o.prompt;
    if (o.systemPrompt === TOPIC_SYSTEM_PROMPT) return mockTopics(o.prompt);
    const context = JSON.parse(o.prompt) as { conversation: { role: string; text: string }[] };
    const message = context.conversation.find((m) => m.role === 'user')?.text ?? '';
    const words = message.split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
    return JSON.stringify({ title: `Mock: ${words || 'new chat'}` });
  }

  /**
   * Adds a message to the session's history (what `getSessionMessages` returns)
   * and touches a placeholder transcript in the fixture config dir, as the
   * real CLI would, so the service's watcher re-indexes the chat. A session
   * resumed from a store (a chat moved here) records into that store only, as
   * the SDK does.
   */
  async record(
    s: ScriptedSession,
    m: { type: 'user' | 'assistant'; uuid: string; message: unknown },
  ): Promise<void> {
    const store = s.options.sessionStore;
    if (store) {
      const { cwd } = s.options;
      const line = { ...m, sessionId: s.id, timestamp: new Date().toISOString(), cwd };
      await store.append({ projectKey: cwd, sessionId: s.id }, [line]);
      return;
    }
    const entry = this.sessions.get(s.id) ?? {
      info: {
        sessionId: s.id,
        summary: '',
        lastModified: Date.now(),
        fileSize: 0,
        cwd: s.options.cwd,
        createdAt: Date.now(),
      },
      messages: [],
    };
    const text = typeof (m.message as { content?: unknown }).content === 'string';
    if (m.type === 'user' && !entry.info.firstPrompt && text) {
      entry.info.firstPrompt = (m.message as { content: string }).content;
    }
    entry.messages.push({
      ...m,
      // Like the CLI's transcript entries (v1.3 analytics reads it).
      timestamp: new Date().toISOString(),
      session_id: s.id,
      parent_tool_use_id: null,
      parent_agent_id: null,
    } as SessionMessage);
    entry.info.lastModified = Date.now();
    entry.info.fileSize = (entry.info.fileSize ?? 0) + 100;
    this.sessions.set(s.id, entry);
    const dir = join(this.claudeDir, 'projects', 'mock');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, `${s.id}.jsonl`), '{"mock":true}\n');
  }
}

export type MockOptions = {
  sessions?: number;
  projects?: number;
  bigSessionMessages?: number;
  port?: number;
  token?: string;
  installSignalHandlers?: boolean;
  /**
   * v1.4: a second machine to pair with instead (see the file comment): its
   * device listener on 127.0.0.1:`port` (0: any free port; tests only) and
   * the well-formed `pairingCode` it keeps live.
   */
  remote?: { port: number; pairingCode: string };
  /** Plan 4: a fake Tasmota Zigbee bridge with the plug `MockPlug` (port 0: any free one). */
  fakeTasmota?: { port: number };
  /**
   * Answer like the phone's core (see the file comment), paired with the remote
   * mock whose device listener is on 127.0.0.1:`pairWith.port`, when given.
   */
  phone?: { pairWith?: { port: number; pairingCode: string } };
};

/** What the mock does where a machine would power off. */
const mockPoweroff = async (): Promise<void> => {
  process.stderr.write('mock: would power off\n');
};

/** The web password of the mock's fake Tasmota switch (user `admin`). */
export const FAKE_TASMOTA_PASSWORD = 'mock-switch';

export type MockService = {
  svc: ServiceHandle;
  dataDir: string;
  claudeDir: string;
  adapter: FakeAdapter;
  /** The fake switch, when `fakeTasmota` was asked for; closed with the service. */
  fakeTasmota?: FakeTasmota;
  /** The phone's: resolves once it paired with `phone.pairWith` (rejects when it gave up). */
  paired?: Promise<void>;
  /** Resolves once the temp dirs are gone after the service closed. */
  removed: Promise<void>;
  /** Files in a chat: the real folder of `proj-47`'s chats (This PC's full mock only). */
  sampleProject?: string;
};

/** How loaded each mock says it is, about: Ubuntu enough for its RAM to turn amber. */
const MOCK_THIS_PC: MockMachine = {
  ram: 48,
  cpu: 15,
  disk: 61,
  cores: 16,
  memoryGb: 32,
  diskGb: 1024,
  upDays: 3,
};
const MOCK_UBUNTU: MockMachine = {
  ram: 84,
  cpu: 37,
  disk: 52,
  cores: 24,
  memoryGb: 64,
  diskGb: 2048,
  upDays: 41,
};

/** A rounded square with a letter, as a mock project's favicon. */
const iconSvg = (fill: string, letter: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
  `<rect width="32" height="32" rx="7" fill="${fill}"/>` +
  `<text x="16" y="22" font-family="sans-serif" font-size="18" font-weight="700" ` +
  `text-anchor="middle" fill="#fff">${letter}</text></svg>`;

/**
 * Icon fixtures for some mock projects (v1.3 §5), laid out the ways real
 * projects keep them, so the real icon search runs on them. The corpus's
 * project folders (`/work/proj-N`) are not on disk; their icons live in
 * `<temp>/projects/proj-N` instead. The other projects get letter tiles.
 */
const MOCK_ICONS: { project: number; files: Record<string, string> }[] = [
  { project: 0, files: { 'favicon.svg': iconSvg('#2563eb', 'P') } },
  {
    project: 1,
    files: {
      'index.html': '<link rel="icon" type="image/svg+xml" href="/brand.svg">',
      'public/brand.svg': iconSvg('#0d9488', 'B'),
    },
  },
  {
    project: 2,
    files: {
      'src/app.html': '<link rel="icon" href="%sveltekit.assets%/favicon.svg" />',
      'static/favicon.svg': iconSvg('#c026d3', 'S'),
    },
  },
  { project: 4, files: { 'apps/web/public/favicon.svg': iconSvg('#ea580c', 'W') } },
  { project: 7, files: { '.github/logo.svg': iconSvg('#16a34a', 'G') } },
];

const writeMockIcons = async (root: string): Promise<Map<string, string>> => {
  const dirs = new Map<string, string>();
  for (const { project, files } of MOCK_ICONS) {
    const dir = join(root, 'projects', `proj-${project}`);
    for (const [rel, body] of Object.entries(files)) {
      const file = join(dir, ...rel.split('/'));
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, body);
    }
    dirs.set(`/work/proj-${project}`, dir);
  }
  return dirs;
};

/**
 * Random bytes that make `DeviceRegistry.createPairingCode` produce `code`
 * (each byte an alphabet index, below its rejection limit).
 */
const fixedPairingRandom = (code: string): ((n: number) => Buffer) => {
  const indexes = [...normalisePairingCode(code)].map((c) => PAIRING_ALPHABET.indexOf(c));
  return (n) => Buffer.from(Array.from({ length: n }, (_, i) => indexes[i % indexes.length]!));
};

/** The mock's own test reset (see the file comment); not a protocol method. */
export const MOCK_FORGET_MOVES = 'mock.forgetMoves';
/** Files in a chat: where the sample project is and which chats edited it (see the file comment). */
export const MOCK_SAMPLE_PROJECT = 'mock.sampleProject';

/** MCP servers in the chat (protocol 12): every chat's servers and the approvals back to the start. */
export const MOCK_MCP_RESET = 'mock.mcpReset';
/** Local callers only: the mock account's usage limit resets now (see the file comment). */
export const MOCK_LIMIT_RESET = 'mock.limitReset';
/** Local callers only: the fake Claude sign-in back to its start (the remote mock: expired). */
export const MOCK_CLAUDE_LOGIN_RESET = 'mock.claudeLoginReset';

/** A machine that's away (see the file comment): the remote mock goes off, and comes back. */
export const MOCK_GO_AWAY = 'mock.goAway';
export const MOCK_COME_BACK = 'mock.comeBack';
/** How long the remote mock takes to boot once its plug is switched on while it's away. */
export const MOCK_BOOT_MS = 2_000;

/**
 * The remote mock as a machine that can be switched off (away machine spec).
 * Away, every device link is cut and no new one gets in, as a PC without
 * power never answers, and its plug is off (0 W). The plug switched on through
 * the fake Tasmota, as Threadgarden does to deliver a message, brings it back
 * `MOCK_BOOT_MS` later; `comeBack` brings it back at once.
 */
class MockPresence {
  constructor(private readonly devices: DeviceDrop) {}

  private away = false;
  private booting: ReturnType<typeof setTimeout> | undefined;
  private svc: ServiceHandle | undefined;
  private plug: FakeDevice | undefined;

  /** What the device listener asks before letting anyone in. */
  readonly reachable = (): boolean => !this.away;

  /** The service exists only after this (`reachable` is passed to `startService`). */
  attach(svc: ServiceHandle): void {
    this.svc = svc;
    svc.onClosed(() => this.stopBooting());
  }

  /** The machine's plug on the fake switch, which tells this when it is switched on. */
  makePlug(): FakeDevice {
    let on = true;
    const switchedOn = (): void => this.switchedOn();
    this.plug = {
      name: 'MockPlug',
      watts: 47,
      get on() {
        return on;
      },
      set on(value: boolean) {
        const was = on;
        on = value;
        if (value && !was) switchedOn();
      },
    };
    return this.plug;
  }

  goAway(): void {
    this.stopBooting();
    this.away = true;
    this.devices.drop();
    if (this.plug) this.plug.on = false;
  }

  comeBack(): void {
    this.stopBooting();
    this.away = false;
    if (this.plug) this.plug.on = true;
  }

  /** Power came back while away: the machine boots. */
  private switchedOn(): void {
    if (!this.away || this.booting) return;
    this.booting = setTimeout(() => {
      this.booting = undefined;
      this.away = false;
    }, MOCK_BOOT_MS);
    this.booting.unref();
  }

  private stopBooting(): void {
    clearTimeout(this.booting);
    this.booting = undefined;
  }
}

/** Updating (protocol 10): the next update fails with `reason`; the busy count `update.start` sees. */
export const MOCK_FAIL_NEXT_UPDATE = 'mock.failNextUpdate';
export const MOCK_SET_BUSY = 'mock.setBusy';
/** Back to the version the mock started with, no status, no busy chats, no queued failure. */
export const MOCK_RESET_UPDATE = 'mock.resetUpdate';

/** The release the main mock's `update.latest` answers; the env variable changes it. */
const mockLatest = (): string => process.env.THREADGARDEN_MOCK_LATEST || '0.99.0';

/** The step between two stages of a pretend update; the env variable changes it. */
const UPDATE_STEP_MS = Number(process.env.THREADGARDEN_MOCK_UPDATE_STEP_MS) || 300;

const FailNextParams = z.object({ reason: UpdateFailureSchema });
const SetBusyParams = z.object({ count: z.number().int().min(0) });

/**
 * A machine that updates itself in pretence: the stages the real updater goes
 * through, then a restart that drops the devices and reports the new version
 * in later `hello`s. No download, no systemd.
 */
class MockUpdater implements Updater {
  constructor(private readonly devices: DeviceDrop) {}

  /** What `hello` reports; the pretend restart changes it. */
  version = pkg.version;
  private current: UpdateStatus = { state: 'idle' };
  private busy = 0;
  private failure: UpdateFailure | undefined;
  private closed = false;
  private epoch = 0;
  private svc: ServiceHandle | undefined;

  /** The service exists only after the updater (it is passed to `startService`). */
  attach(svc: ServiceHandle): void {
    this.svc = svc;
    svc.onClosed(() => {
      this.closed = true;
    });
  }

  failNext(reason: UpdateFailure): void {
    this.failure = reason;
  }

  setBusy(count: number): void {
    this.busy = count;
  }

  /** A test's clean slate: an update still in its steps stops there (the epoch no longer matches). */
  reset(): void {
    this.epoch++;
    this.version = pkg.version;
    this.current = { state: 'idle' };
    this.busy = 0;
    this.failure = undefined;
  }

  // The `update` capability is offered on every OS, unlike the real updater's.
  supported(): boolean {
    return true;
  }

  status(): UpdateStatus {
    return this.current;
  }

  async reconcile(): Promise<void> {}

  async start(version: string, force: boolean): Promise<UpdateStartResult> {
    if (!VERSION_PATTERN.test(version)) {
      throw new ServiceError(UPDATE_ERRORS.INVALID_VERSION, 'That is not a release version');
    }
    if (version === this.version) {
      throw new ServiceError(UPDATE_ERRORS.ALREADY_CURRENT, `This machine already runs ${version}`);
    }
    if (this.current.state === 'running') {
      throw new ServiceError(UPDATE_ERRORS.UPDATE_RUNNING, 'An update is already running');
    }
    if (!force && this.busy > 0) return { started: false, busy: this.busy };
    this.stage(version, 'downloading');
    void this.perform(version);
    return { started: true };
  }

  private async perform(version: string): Promise<void> {
    const epoch = this.epoch;
    const from = this.version;
    const failure = this.failure;
    this.failure = undefined;
    await sleep(UPDATE_STEP_MS);
    if (epoch !== this.epoch) return;
    if (failure) {
      this.tell({
        state: 'failed',
        version,
        from,
        reason: failure,
        detail: `Mock: ${failure} failed`,
      });
      return;
    }
    this.stage(version, 'installing');
    await sleep(UPDATE_STEP_MS);
    if (epoch !== this.epoch) return;
    this.stage(version, 'restarting');
    await sleep(UPDATE_STEP_MS);
    if (this.closed || epoch !== this.epoch) return;
    // The restart: the devices lose their sockets, the new version answers the next hello.
    this.version = version;
    this.devices.drop();
    this.tell({ state: 'done', version, from, skipped: [] });
  }

  private stage(version: string, stage: UpdateStage): void {
    this.tell({ state: 'running', version, from: this.version, stage });
  }

  private tell(s: UpdateStatus): void {
    this.current = s;
    if (!this.closed) this.svc?.broadcast({ event: 'update.progress', data: s });
  }
}

const invalid = (id: number, message: string) => ({
  id,
  error: { code: 'INVALID_PARAMS', message },
});

/**
 * Answers the mock-only methods from local callers before the router sees them;
 * `mock.goAway` and `mock.comeBack` only on the remote mock (`presence`).
 */
const addMockMethods = (
  svc: ServiceHandle,
  updater: MockUpdater,
  presence: MockPresence | undefined,
  resetMcp: () => void,
  resetLimit: () => void,
  login: MockClaudeLogin,
  adapter: ScriptedAdapter,
  root: string,
  sample?: { path: string; sessionIds: string[] },
): void => {
  const dispatch = svc.router.dispatch.bind(svc.router);
  svc.router.dispatch = async (req, ctx) => {
    // The fake sign-in answers every caller, as the real one will.
    switch (req.method) {
      case 'claude.account':
        return { id: req.id, result: login.get() };
      case 'claude.signIn':
        return { id: req.id, result: login.signIn() };
      case 'claude.signOut':
        login.signOut();
        return { id: req.id, result: {} };
      case 'claude.signInCancel':
        login.cancel();
        return { id: req.id, result: {} };
      case 'claude.signInCode': {
        const code = (req.params as { code?: unknown } | undefined)?.code;
        if (typeof code !== 'string' || code === '') return invalid(req.id, 'Missing code');
        try {
          return { id: req.id, result: login.signInCode(code) };
        } catch (err) {
          return {
            id: req.id,
            error: {
              code: CLAUDE_LOGIN_ERRORS.failed,
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }
      case 'hello': {
        const res = await dispatch(req, ctx);
        const machine =
          'result' in res
            ? (res.result as { machine?: { capabilities?: string[] } }).machine
            : undefined;
        if (machine?.capabilities && !machine.capabilities.includes(CLAUDE_LOGIN_CAPABILITY)) {
          machine.capabilities = [...machine.capabilities, CLAUDE_LOGIN_CAPABILITY];
        }
        return res;
      }
    }
    if (ctx.origin !== 'local') return dispatch(req, ctx);
    switch (req.method) {
      case 'mock.agentTeam':
        if ((req.params as { enabled?: unknown } | undefined)?.enabled === true)
          adapter.requireCodex = async () => {};
        else delete adapter.requireCodex;
        return { id: req.id, result: {} };
      case MOCK_CLAUDE_LOGIN_RESET:
        login.reset();
        return { id: req.id, result: {} };
      case MOCK_GO_AWAY:
        if (!presence) return dispatch(req, ctx);
        presence.goAway();
        return { id: req.id, result: {} };
      case MOCK_COME_BACK:
        if (!presence) return dispatch(req, ctx);
        presence.comeBack();
        return { id: req.id, result: {} };
      case MOCK_FORGET_MOVES:
        await svc.forgetMoves();
        return { id: req.id, result: {} };
      case MOCK_MCP_RESET:
        resetMcp();
        return { id: req.id, result: {} };
      case MOCK_LIMIT_RESET:
        resetLimit();
        return { id: req.id, result: {} };
      case MOCK_FAIL_NEXT_UPDATE: {
        const p = FailNextParams.safeParse(req.params);
        if (!p.success) return invalid(req.id, p.error.message);
        updater.failNext(p.data.reason);
        return { id: req.id, result: {} };
      }
      case MOCK_SET_BUSY: {
        const p = SetBusyParams.safeParse(req.params);
        if (!p.success) return invalid(req.id, p.error.message);
        updater.setBusy(p.data.count);
        return { id: req.id, result: {} };
      }
      case MOCK_RESET_UPDATE:
        updater.reset();
        return { id: req.id, result: {} };
      case 'mock.threadProject': {
        // A fresh Git repo for each run, removed with the mock (also on the remote).
        const path = join(root, 'thread-demo-' + randomUUID());
        await writeSampleProject(path);
        return { id: req.id, result: { path } };
      }
      case MOCK_SAMPLE_PROJECT:
        if (!sample) return invalid(req.id, 'This mock has no sample project');
        return { id: req.id, result: sample };
      default:
        return dispatch(req, ctx);
    }
  };
};

/** The phone's name, as the phone's core and the remote mock's devices list say it. */
export const PHONE_NAME = 'Phone';
/** How long the phone mock keeps trying to pair while the remote mock isn't up yet. */
const PHONE_PAIR_TRIES = 240;
const PHONE_PAIR_RETRY_MS = 500;

/**
 * The core's own table of the methods it answers and refuses, which its
 * contract test writes (`core-answers/methods.json`, from `REFUSED` in the
 * core's `methods.rs`): read, not copied, so the mock can't drift from it.
 */
const CORE_METHODS = new URL(
  '../../../protocol/test/fixtures/core-answers/methods.json',
  import.meta.url,
);

/** The methods the phone's core answers with `METHOD_NOT_FOUND`. */
export const refusedByThePhone = (): string[] => {
  const table = JSON.parse(readFileSync(CORE_METHODS, 'utf8')) as { refused?: unknown };
  if (!Array.isArray(table.refused)) throw new Error(`No refused list in ${CORE_METHODS.href}`);
  return table.refused.filter((m): m is string => typeof m === 'string');
};

/**
 * The phone's core answers `hello` with an empty machine, has no Claude Code
 * and refuses what it doesn't answer (as `methods.rs` in the core does): the
 * main mock answers the same. Resolves to the service's own dispatch, which
 * the mock pairs through itself, never through the table's refusals.
 */
const answerLikeThePhone = (svc: ServiceHandle): ServiceHandle['router']['dispatch'] => {
  const dispatch = svc.router.dispatch.bind(svc.router);
  const refused = new Set(refusedByThePhone());
  svc.router.dispatch = async (req, ctx) => {
    if (refused.has(req.method)) {
      return {
        id: req.id,
        error: { code: 'METHOD_NOT_FOUND', message: `Unknown method ${req.method}` },
      };
    }
    const res = await dispatch(req, ctx);
    if (!('result' in res)) return res;
    if (req.method === 'hello') {
      const hello = res.result as { machine?: Record<string, unknown> };
      if (!hello.machine) return res;
      return {
        ...res,
        result: {
          ...hello,
          machine: {
            id: hello.machine.id,
            name: PHONE_NAME,
            platform: 'linux',
            headless: false,
            home: '',
            capabilities: [],
          },
        },
      };
    }
    if (req.method === 'update.latest') {
      // As the core answers: the release's APK too (the screens' Download opens it).
      const { version } = res.result as { version: string };
      return {
        ...res,
        result: {
          version,
          url: `https://github.com/JiriPlasek/ThreadGarden/releases/download/v${version}/threadgarden-${version}.apk`,
        },
      };
    }
    if (req.method === 'system.status') {
      return {
        ...res,
        result: {
          claude: { found: false },
          externalAvailable: false,
          indexing: { done: 0, total: 0 },
        },
      };
    }
    return res;
  };
  return dispatch;
};

/**
 * Pairs the phone mock with the remote mock through the service's own
 * `dispatch` (whatever the core's table says of `machines.pair`), waiting for
 * it to answer; throws when it never does.
 */
const pairPhone = async (
  svc: ServiceHandle,
  dispatch: ServiceHandle['router']['dispatch'],
  to: { port: number; pairingCode: string },
): Promise<void> => {
  let closed = false;
  svc.onClosed(() => (closed = true));
  let last: unknown;
  for (let i = 0; i < PHONE_PAIR_TRIES; i++) {
    if (closed) return;
    try {
      const res = await dispatch(
        {
          id: 0,
          method: 'machines.pair',
          params: {
            address: '127.0.0.1',
            port: to.port,
            code: to.pairingCode,
            deviceName: PHONE_NAME,
          },
        },
        { clientId: 'mock', origin: 'local' },
      );
      if ('error' in res) throw new Error(`machines.pair: ${res.error.message}`);
      return;
    } catch (err) {
      last = err;
      await sleep(PHONE_PAIR_RETRY_MS);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
};

/** Calls `method` as this machine's own desktop would (origin local); throws its error. */
const callLocal = async (svc: ServiceHandle, method: string, params: unknown): Promise<void> => {
  const res = await svc.router.dispatch(
    { id: 0, method, params },
    { clientId: 'mock', origin: 'local' },
  );
  if ('error' in res) throw new Error(`${method}: ${res.error.message}`);
};

/** Starts the mock service; its temp dirs are removed when it closes. */
export const startMockService = async (o: MockOptions = {}): Promise<MockService> => {
  const remote = o.remote;
  const phone = o.phone;
  if (remote && phone) throw new Error('The mock is a remote machine or the phone, not both');
  for (const code of [remote?.pairingCode, phone?.pairWith?.pairingCode]) {
    if (code !== undefined && !isWellFormedPairingCode(code)) {
      throw new Error(`Invalid pairing code ${code}: 12 of ${PAIRING_ALPHABET}, dashes allowed`);
    }
  }
  const root = makeOwnedDir(MOCK_DIR_PREFIX);
  const dataDir = join(root, 'data');
  const claudeDir = join(root, 'claude');
  await mkdir(join(claudeDir, 'projects'), { recursive: true });
  const adapter = new ScriptedAdapter(claudeDir, remote !== undefined);
  const mcpFiles = new MockMcpFiles();
  const corpus = generateCorpus({
    // The phone runs no chats: it has none of its own.
    sessions: o.sessions ?? (phone ? 0 : remote ? REMOTE_SESSIONS : 1000),
    projects: o.projects ?? (phone ? 0 : remote ? 1 : 50),
    bigSessionMessages: o.bigSessionMessages ?? (remote || phone ? 0 : 2000),
    // Dated up to now, with models, tokens and tool calls: the Analytics view has data.
    recent: { now: Date.now(), days: HISTORY_DAYS },
  });
  // Files in a chat: This PC's mock gives one project's chats a real folder (when it has that
  // project), with edits in two of its chats' transcripts. Its name stays `proj-47`.
  const sampleCwd = `/work/proj-${SAMPLE_PROJECT_INDEX}`;
  const sampleProject =
    !remote && !phone && (o.projects ?? 50) > SAMPLE_PROJECT_INDEX
      ? join(root, 'work', `proj-${SAMPLE_PROJECT_INDEX}`)
      : undefined;
  if (sampleProject) {
    await writeSampleProject(sampleProject).catch(async (err: unknown) => {
      await removeOwnedDir(root);
      throw err;
    });
  }
  // Deleting in the Files tree: into the mock's own trash (a freedesktop one on
  // every host), never the developer's real bin.
  const mockHome = join(root, 'home');
  await mkdir(join(mockHome, '.local', 'share', 'Trash'), { recursive: true });
  const sampleEditors: string[] = [];
  let sampleChats = 0;
  for (const [id, s] of corpus.sessions) {
    // The second machine's chats all belong to its one project.
    if (remote) s.info.cwd = REMOTE_PROJECT_PATH;
    if (sampleProject && s.info.cwd === sampleCwd) {
      s.info.cwd = sampleProject;
      if (sampleChats < 2) {
        const which = sampleChats as 0 | 1;
        s.messages.push(...sampleEdits(id, sampleProject, s.info.lastModified, which));
        sampleEditors.push(id);
      }
      sampleChats++;
    }
    adapter.sessions.set(id, s);
  }
  // The long chat goes on before what the SDK gives of it: parts of 1,000 short turns.
  const long = adapter.sessions.get('session-big');
  if (long) {
    long.info.fileSize = Math.round(1.1 * 1024 ** 3);
    adapter.earlier.set(
      'session-big',
      [0, 1, 2].map((part) =>
        Array.from({ length: 2000 }, (_, i) => {
          const n = part * 1000 + (i >> 1) + 1;
          const asks = i % 2 === 0;
          return {
            type: asks ? 'user' : 'assistant',
            uuid: `big-${asks ? 'q' : 'a'}${n}`,
            session_id: 'session-big',
            parent_tool_use_id: null,
            timestamp: new Date(long.info.createdAt! - (3001 - n) * 60_000).toISOString(),
            message: asks
              ? { role: 'user', content: `Earlier question ${n}` }
              : { role: 'assistant', content: [{ type: 'text', text: `Earlier answer ${n}` }] },
          } as unknown as SessionMessage;
        }),
      ),
    );
  }
  const iconDirs = remote || phone ? new Map<string, string>() : await writeMockIcons(root);

  // One "external" Claude Code session (This PC's mock only), so the UI's
  // external states and resume block show.
  const externalId = remote || phone ? undefined : corpus.sessions.keys().next().value;
  const externals = externalId
    ? [
        {
          pid: 4242,
          cwd: corpus.sessions.get(externalId)?.info.cwd ?? '/',
          kind: 'interactive',
          startedAt: Date.now() - 10 * 60_000,
          sessionId: externalId,
          status: 'idle',
        },
      ]
    : [];

  const devices = new DeviceDrop();
  const presence = remote ? new MockPresence(devices) : undefined;
  let fakeTasmota: FakeTasmota | undefined;
  try {
    if (o.fakeTasmota) {
      fakeTasmota = await startFakeTasmota({
        kind: 'zigbee',
        password: FAKE_TASMOTA_PASSWORD,
        port: o.fakeTasmota.port,
      });
      fakeTasmota.devices.clear();
      fakeTasmota.devices.set(
        '0x863B',
        presence?.makePlug() ?? { name: 'MockPlug', on: true, watts: 47 },
      );
    }
    const updater = new MockUpdater(devices);
    const load = remote ? MOCK_UBUNTU : MOCK_THIS_PC;
    // The phone runs no chats, so it has no usage of its own; nor has it a day to show.
    if (!phone) await seedDb(dataDir, load);
    const svc = await startService({
      dataDir,
      serviceVersion: () => updater.version,
      update: { updater, latest: { get: async () => mockLatest() } },
      claudeConfigDir: claudeDir,
      adapter,
      claude: { path: 'mock-claude', version: MOCK_VERSION },
      externalRun: async () => JSON.stringify(externals),
      // The corpus's project folders (/work/proj-N) are not on disk: none is missing.
      folderStat: async () => true,
      machineLoad: mockLoad(load),
      moveGit: mockMoveGit,
      mcpFiles,
      shell: {
        pty: mockPty,
        line: (command) => ({ file: 'mock-sh', args: ['-c', command] }),
        killTree: mockKillTree,
      },
      mcpConfig: adapter.mcpConfig,
      projectIconSearch: async (projectPath) => {
        const dir = iconDirs.get(projectPath.replace(/\\/g, '/'));
        return dir ? findProjectIcon(dir) : null;
      },
      ...(o.port === undefined ? {} : { port: o.port }),
      ...(o.token === undefined ? {} : { token: o.token }),
      installSignalHandlers: o.installSignalHandlers ?? true,
      // Never the real `systemctl poweroff`: a mock must not power off a developer's machine.
      poweroff: mockPoweroff,
      // The mock worker models the Linux power-capable worker on every test host.
      platform: remote ? 'linux' : process.platform,
      memoryLimiter: mockMemoryLimiter(load),
      // Never detected: a mock run inside WSL is not a Windows worker.
      host: null,
      filesTrash: { platform: 'linux', home: mockHome },
      ...(remote
        ? {
            headless: true,
            // Test-only: loopback (Ruling R4). `bin.ts` lets the service find its private addresses.
            remote: {
              port: remote.port,
              addresses: ['127.0.0.1'],
              reachable: presence!.reachable,
              exposeDrop: devices.expose,
            },
            pairingRandom: fixedPairingRandom(remote.pairingCode),
          }
        : {}),
    });
    updater.attach(svc);
    presence?.attach(svc);
    adapter.port = svc.port;
    adapter.login.attach(svc);
    addMockMethods(
      svc,
      updater,
      presence,
      () => {
        mcpFiles.reset();
        adapter.resetMcp();
      },
      () => svc.usage?.observeEvent('mock', adapter.resetLimit()),
      adapter.login,
      adapter,
      root,
      sampleProject ? { path: sampleProject, sessionIds: sampleEditors } : undefined,
    );
    const ownDispatch = phone ? answerLikeThePhone(svc) : undefined;
    if (remote) {
      // The real service retries a listener that failed to start; a test mock must say so at once.
      if (!svc.remote) {
        await svc.close();
        throw new Error(`The device listener did not start on 127.0.0.1:${remote.port}`);
      }
      // A recognisable name, and the code live from the start for as long as the mock runs
      // (as if the owner ran `threadgarden pair` again whenever it expired or was spent).
      await callLocal(svc, 'machine.rename', { name: REMOTE_MACHINE_NAME });
      // Create in inside the mock's temp dir: a chat moved here (or a new project) never
      // touches a folder outside it.
      const createIn = join(root, 'projects');
      await mkdir(createIn, { recursive: true });
      await callLocal(svc, 'uiState.set', { key: CREATE_IN_KEY, value: createIn });
      const keepCodeLive = (): void =>
        void callLocal(svc, 'pairing.create', {}).catch((err: unknown) =>
          process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`),
        );
      keepCodeLive();
      const timer = setInterval(keepCodeLive, PAIRING_REFRESH_MS);
      timer.unref();
      svc.onClosed(() => clearInterval(timer));
    }
    // The mock account's usage is known from the start (v1.3 B), so the meter shows at once.
    // The phone runs no chats, so it has no usage of its own.
    if (!phone) {
      svc.usage?.observeEvent('mock', {
        status: 'allowed',
        rateLimitType: 'five_hour',
        utilization: MOCK_USAGE_START,
        resetsAt: Math.floor((Date.now() + MOCK_WINDOW_MS) / 1000),
      });
      svc.usage?.observeEvent('mock', {
        status: 'allowed',
        rateLimitType: 'seven_day',
        utilization: 0.23,
        resetsAt: MOCK_WEEKLY_RESET / 1000,
      });
    }
    // In the background: the remote mock may still be starting.
    const paired =
      phone?.pairWith && ownDispatch ? pairPhone(svc, ownDispatch, phone.pairWith) : undefined;
    paired?.catch((err: unknown) =>
      process.stderr.write(
        `The phone mock could not pair: ${err instanceof Error ? err.message : String(err)}\n`,
      ),
    );
    const removed = new Promise<void>((resolve) =>
      svc.onClosed(() => {
        void fakeTasmota?.close().catch(() => {});
        void removeOwnedDir(root).then(resolve);
      }),
    );
    return {
      svc,
      dataDir,
      claudeDir,
      adapter,
      ...(fakeTasmota ? { fakeTasmota } : {}),
      ...(paired ? { paired } : {}),
      removed,
      ...(sampleProject ? { sampleProject } : {}),
    };
  } catch (err) {
    await fakeTasmota?.close().catch(() => {});
    await removeOwnedDir(root);
    throw err;
  }
};

/** Whether the flag `--name` is in argv. */
const flag = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

/** `--name value` / `--name=value` from argv, else the env variable. */
const option = (name: string, envName?: string): string | undefined => {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === `--${name}`) return argv[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return (envName && process.env[envName]) || undefined;
};

/** A port option (0: any free port); exits with a message when it is not one. */
const portOption = (name: string, envName?: string): number | undefined => {
  const text = option(name, envName);
  const port = text === undefined ? undefined : Number(text);
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) {
    process.stderr.write(`Invalid port: ${text}\n`);
    process.exit(1);
  }
  return port;
};

const isEntry = (): boolean =>
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

/** How long a stopped mock may take to close before it just exits (its temp dir goes at exit). */
const STOP_MS = 5_000;

/**
 * Closes the mock on every signal that asks a process to end. Ours rather than
 * the service's own, which take each signal once: Playwright signals the whole
 * process group and tsx passes the signal on, and the second one would end the
 * mock halfway through its cleanup.
 */
const stopOn = (started: () => MockService | undefined): void => {
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    const mock = started();
    if (!mock) process.exit(1);
    setTimeout(() => process.exit(1), STOP_MS).unref();
    // `removed` then exits.
    void mock.svc.close();
  };
  // SIGHUP: the terminal closed. SIGBREAK: Ctrl+Break on Windows.
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.on(signal, stop);
};

if (isEntry()) {
  const port = portOption('port', 'THREADGARDEN_MOCK_PORT');
  const token = option('token', 'THREADGARDEN_MOCK_TOKEN');
  let remote: MockOptions['remote'];
  if (flag('remote')) {
    const pairingCode = option('pairing-code');
    if (pairingCode === undefined) {
      process.stderr.write('--remote needs --pairing-code <code>, such as TEST-TEST-TEST\n');
      process.exit(1);
    }
    remote = { port: portOption('remote-port') ?? REMOTE_PORT, pairingCode };
  }
  const fakeTasmota = flag('fake-tasmota')
    ? { port: portOption('fake-tasmota-port') ?? 0 }
    : undefined;
  let phone: MockOptions['phone'];
  if (process.env.MOCK_PHONE === '1' || flag('phone')) {
    if (remote) {
      process.stderr.write('MOCK_PHONE is the main mock: it does not take --remote\n');
      process.exit(1);
    }
    const pairingCode = option('pairing-code');
    // No default port: 47380 may be a real machine's, and the mock must never pair with one.
    const pairPort = portOption('pair-port');
    if ((pairingCode === undefined) !== (pairPort === undefined)) {
      process.stderr.write('MOCK_PHONE pairs with --pair-port <port> and --pairing-code <code>\n');
      process.exit(1);
    }
    phone =
      pairingCode === undefined || pairPort === undefined
        ? {}
        : { pairWith: { port: pairPort, pairingCode } };
  }
  let mock: MockService | undefined;
  stopOn(() => mock);
  sweepOwnedDirs(MOCK_DIR_PREFIX)
    .then(() =>
      startMockService({
        installSignalHandlers: false,
        ...(fakeTasmota ? { fakeTasmota } : {}),
        ...(phone ? { phone } : {}),
        ...(port === undefined ? {} : { port }),
        ...(token === undefined ? {} : { token }),
        ...(remote ? { remote } : {}),
      }),
    )
    .then(async (started) => {
      mock = started;
      const { dataDir, claudeDir, fakeTasmota: switchHandle, removed, sampleProject } = started;
      const discovery = await readDiscovery(dataDir);
      if (switchHandle) {
        process.stderr.write(
          `Fake Tasmota switch at ${switchHandle.address} (user admin, password ${FAKE_TASMOTA_PASSWORD}), plug MockPlug at 47 W\n`,
        );
      }
      process.stdout.write(
        `${JSON.stringify({ ...discovery, dataDir, claudeDir, ...(sampleProject ? { sampleProject } : {}) })}\n`,
      );
      void removed.then(() => process.exit(0));
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
