/**
 * Claude in Threadgarden (spec "Claude in Threadgarden"): what a chat
 * Threadgarden runs is told about where it runs, and the in-process MCP
 * server `threadgarden_app` the Agent SDK hands its process.
 *
 * The tools only point: `suggest_open` and `suggest_diff` are shown in the
 * chat as a card the user may click (the desktop renders the tool call; no
 * transcript item of their own), `open_tabs` names the chat's files open in
 * Threadgarden (paths only, never their text or selection). Nothing opens,
 * and nothing of the editor reaches Claude, without the user doing it. Paths
 * are checked like `files.*` (inside the chat's folder, symlinks resolved).
 * They change nothing, so they run without a permission prompt.
 *
 * Since 0.17.2 (design 2026-12-14-claude-processes-followups-design.md) Claude
 * may also read and edit the Processes panel's saved commands, and schedule a
 * message in its own chat. Listing entries needs no approval. Changes to saved
 * commands and scheduled messages use the chat's ordinary permission prompt.
 * Opted-in folders also offer process controls with their own per-call
 * approval inside the handler, including in bypass mode. Codex exposes these
 * through its native dynamic tools. A chat that may coordinate threads has the
 * thread tools too (`thread-tools.ts`).
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createSdkMcpServer, tool, type AnyZodRawShape } from '@anthropic-ai/claude-agent-sdk';
import {
  FILE_TEXT_MAX,
  FILES_ERRORS,
  PROCESS_NAME_MAX,
  SHELL_COMMAND_MAX,
  TEAM_HANDOFF_MAX,
  type ProcessList,
  type SavedCommand,
} from '@threadgarden/protocol';
import { z } from 'zod';
import { ServiceError } from '../errors.js';
import { resolveInProject, transcriptRel } from '../files/project-path.js';
import { PROCESS_ACTIONS, type AgentProcesses } from '../processes/agent.js';
import {
  callProcessTool,
  PROCESS_DESCRIPTIONS,
  PROCESS_INPUT,
  TG_PROCESS_TOOLS,
  TG_SERVER,
  type ProcessGuardFactory,
} from './process-tools.js';
import {
  callThreadTool,
  TG_THREAD_TOOLS,
  THREAD_DESCRIPTIONS,
  THREAD_INPUT,
  THREAD_TOOLS,
  type TgThreads,
  type ThreadGuardFactory,
} from './thread-tools.js';

export { TG_SERVER };
const PREFIX = `mcp__${TG_SERVER}__`;
/**
 * Read tools that need no approval, whichever server offers them. Process output
 * requires consent on each call; the thread tools are allowed for Threadgarden's
 * own server only (`inThreadgarden`).
 */
export const TG_READ_TOOLS = [
  `${PREFIX}suggest_open`,
  `${PREFIX}suggest_diff`,
  `${PREFIX}open_tabs`,
  `${PREFIX}list_processes`,
] as const;

/** Every tool's name as Claude Code calls it. */
export const TG_TOOL_NAMES = [
  ...TG_READ_TOOLS,
  `${PREFIX}save_process`,
  `${PREFIX}delete_process`,
  `${PREFIX}order_processes`,
  `${PREFIX}schedule_followup`,
  ...TG_PROCESS_TOOLS,
  ...TG_THREAD_TOOLS,
] as const;

const TOOL_SET: ReadonlySet<string> = new Set(TG_TOOL_NAMES);
const READ_SET: ReadonlySet<string> = new Set(TG_READ_TOOLS);

/**
 * One of Threadgarden's own tools, by its exact name: a project server
 * named `threadgarden_app__x` makes names that start the same.
 */
export const isThreadgardenTool = (name: string): boolean => TOOL_SET.has(name);

/** A read tool that runs without asking. */
export const isTgReadTool = (name: string): boolean => READ_SET.has(name);

const LINKS =
  'When you mention a file, write its path relative to the working folder, with a line or ' +
  'lines where it helps (src/app.ts:42 or src/app.ts:42-50): Threadgarden turns these into ' +
  'links the user can click. Always write the full path from the working folder, even ' +
  'right after naming a folder. The user may send you lines from a file as a quoted block ' +
  'headed by its path and lines.';

const TEAM =
  'In a team chat, Threadgarden passes the turn to your peer only when your final line is ' +
  `@Claude or @Codex followed by a request of at most ${TEAM_HANDOFF_MAX.toLocaleString('en-US')} ` +
  'characters (the same limit holds for a /goal @progress report). Your peer sees the ' +
  'conversation, so put long details above that line and refer to them.';

/** Appended to Claude Code's own system prompt (the `claude_code` preset's `append`). */
export const CLAUDE_APPEND =
  'You are running inside Threadgarden, an app where the user reads this chat with its ' +
  'files open in tabs beside it. To point the user at a file, use the threadgarden tools: ' +
  'suggest_open shows a button that opens a file at the lines you give, suggest_diff one ' +
  'that opens what changed in a file. Nothing opens unless the user clicks it. open_tabs ' +
  'lists the files the user has open. list_processes, save_process, delete_process and ' +
  "order_processes manage the saved commands in the chat's Processes panel (the scripts " +
  "found in the project's files always stay), and schedule_followup sends a message in " +
  `this chat later. The user sees each change. ${LINKS} ${TEAM}`;

/** A Codex chat's developer instructions. */
export const CODEX_INSTRUCTIONS =
  'You are running inside Threadgarden, an app where the user reads this chat with its ' +
  `files open in tabs beside it. ${LINKS} ${TEAM} ` +
  'For questionnaires and multiple-choice decisions, use request_user_input when available. ' +
  'Split longer questionnaires into batches as needed. Plain chat text is never interactive.';

/** The Processes panel of the chat's folder, as its tools may use it (`ProcessManager`). */
export type TgProcesses = {
  agent?: AgentProcesses;
  list(): Promise<ProcessList>;
  /** Adds a saved command, or with `id` changes that one. */
  save(c: { id?: string; name: string; command: string }): SavedCommand;
  remove(id: string): void;
  /** The saved commands in this order, the rest after them. */
  order(ids: string[]): void;
};

/** The chat's scheduled sends, as `schedule_followup` may use them (`ScheduledSends`). */
export type TgFollowUps = {
  /** This chat's sends still waiting. */
  pending(): number;
  schedule(text: string, sendAt: number): void;
};

/**
 * What a chat's tools may know of and do in Threadgarden: the paths its
 * connections have open, and (where wired) its folder's Processes panel and
 * its scheduled sends and its threads.
 */
export type ThreadgardenContext = {
  openTabs(): readonly string[];
  processes?: TgProcesses | undefined;
  processGuard?: ProcessGuardFactory;
  followUps?: TgFollowUps | undefined;
  threads?: TgThreads | undefined;
  threadGuard?: ThreadGuardFactory | undefined;
  /** The chat is a coordinator's thread. */
  isThread?: true;
};

export type TgToolDeps = ThreadgardenContext & {
  /** The chat's folder. */
  cwd: string;
  platform?: NodeJS.Platform;
  /** Tests: how a path's real name is looked up (default `fs.realpath`). */
  realpath?: (p: string) => Promise<string>;
  /** Tests: the clock (default `Date.now`). */
  now?: () => number;
};

/** A follow-up is at least this many minutes away, and at most a week. */
export const FOLLOWUP_MIN_MINUTES = 1;
export const FOLLOWUP_MAX_MINUTES = 7 * 24 * 60;
/** A chat with this many sends waiting gets no more follow-ups. */
export const FOLLOWUPS_MAX_PENDING = 5;

const NOT_HERE_PROCESSES = 'The Processes panel is not available for this chat here.';
const NOT_HERE_FOLLOWUPS = 'Scheduling a follow-up is not available for this chat here.';

/** The machine's local date and time with its offset: "2026-12-14 11:20 (UTC+01:00)". */
const localTime = (ms: number): string => {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}:${two(d.getMinutes())} (UTC${sign}${two(Math.floor(a / 60))}:${two(a % 60)})`
  );
};

/** "20 minutes", "1 hour", "2 hours 5 minutes", "3 days". */
const duration = (minutes: number): string => {
  const unit = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts = [
    days ? unit(days, 'day') : '',
    hours ? unit(hours, 'hour') : '',
    mins ? unit(mins, 'minute') : '',
  ].filter(Boolean);
  return parts.join(' ');
};

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };
const ok = (text: string): Result => ({ content: [{ type: 'text', text }] });
const refused = (text: string): Result => ({ content: [{ type: 'text', text }], isError: true });

/**
 * Ends each accepted suggestion's answer. The app's card reads the path back
 * from "Shown to the user as a button: Open <path>. <this>" (its
 * `acceptedPath`, in components/chat/tools.ts): keep the two in step.
 */
const NOTHING_OPENS = 'It opens only if they click it.';

const looksAbsolute = (p: string): boolean => /^[\\/]/.test(p) || /^[A-Za-z]:([\\/]|$)/.test(p);

/** A line count, or null for a file that isn't text (or is too big to count). */
const lineCount = async (abs: string, size: number): Promise<number | null> => {
  if (size > FILE_TEXT_MAX) return null;
  const buf = await readFile(abs);
  if (buf.subarray(0, 8192).includes(0)) return null;
  if (buf.length === 0) return 1;
  let n = 1;
  for (const b of buf) if (b === 10) n++;
  // A last line break ends the last line; it doesn't start another.
  return buf[buf.length - 1] === 10 ? n - 1 : n;
};

const lines = (from?: number, to?: number): string =>
  from === undefined ? '' : to !== undefined && to !== from ? `:${from}-${to}` : `:${from}`;

/** `src/a.ts:12` or `src/a.ts:12-14`: the path and the lines written into it (not a drive's `C:12`). */
const lineSuffix = (p: string): { path: string; line: number; endLine?: number } | null => {
  const m = /^(.*?):(\d+)(?:-(\d+))?$/.exec(p);
  if (!m || /^[A-Za-z]$/.test(m[1]!)) return null;
  return {
    path: m[1]!,
    line: Number(m[2]),
    ...(m[3] === undefined ? {} : { endLine: Number(m[3]) }),
  };
};

/** Why a path was refused, as Claude reads it. */
const problem = (err: unknown, shown: string): Result => {
  if (!(err instanceof ServiceError)) throw err;
  switch (err.code) {
    case FILES_ERRORS.outsideProject:
      return refused(`${shown} is outside this chat's folder. Use a path inside it.`);
    case FILES_ERRORS.notFound:
      return refused(`${shown} doesn't exist.`);
    case FILES_ERRORS.permission:
      return refused(`No permission to read ${shown}.`);
    default:
      return refused(err.message);
  }
};

/** The tools' handlers (tested without an MCP server around them). */
export const tgHandlers = (deps: TgToolDeps) => {
  const platform = deps.platform ?? process.platform;
  const realpathOf = deps.realpath ?? realpath;

  /** `p` as a path relative to the chat's folder, or a refusal. */
  const relative = async (p: string): Promise<string | Result> => {
    const given = p.trim();
    if (given === '' || given.includes('\0')) return refused('Give the path of a file.');
    const outside = refused(`${given} is outside this chat's folder. Use a path inside it.`);
    if (given.startsWith('~')) return outside;
    if (!looksAbsolute(given)) return given;
    // The folder by both its names: as the chat has it, and its real path.
    const real = await realpathOf(deps.cwd).catch(() => deps.cwd);
    const asGiven = transcriptRel(given, [deps.cwd, real], platform);
    if (asGiven !== null) return asGiven;
    // Never looked up on a share (`\\host\share`, `//host/share`, `\\?\UNC\…`)
    // or another drive: on Windows that connects to it, which hands over the
    // user's credentials. The agent may write anything.
    const api = platform === 'win32' ? path.win32 : path.posix;
    const rootOf = (p: string): string => api.parse(p).root.toLowerCase();
    if (/^[\\/]{2}/.test(given) || rootOf(given) !== rootOf(real)) return outside;
    // The path by its real name (another name of the folder, a symlink); a
    // deleted file by its folder's.
    const realGiven =
      (await realpathOf(given).catch(() => null)) ??
      (await realpathOf(api.dirname(given))
        .then((dir) => api.join(dir, api.basename(given)))
        .catch(() => null));
    return (realGiven && transcriptRel(realGiven, [real], platform)) ?? outside;
  };

  const suggestOpen = async (a: {
    path: string;
    line?: number;
    endLine?: number;
    reason?: string;
  }): Promise<Result> => {
    let { path: p, line, endLine } = a;
    const suffix = line === undefined ? lineSuffix(p) : null;
    if (suffix) {
      p = suffix.path;
      line = suffix.line;
      if (suffix.endLine !== undefined) endLine = suffix.endLine;
    }
    const rel = await relative(p);
    if (typeof rel !== 'string') return rel;
    if (endLine !== undefined && line === undefined) line = endLine;
    if (line !== undefined && endLine !== undefined && endLine < line)
      return refused('endLine must be at or after line.');
    try {
      const where = await resolveInProject(deps.cwd, rel, { platform });
      const info = await stat(where.abs);
      if (info.isDirectory()) return refused(`${where.rel} is a folder. Suggest a file in it.`);
      // A pipe or device would never finish reading.
      if (!info.isFile()) return refused(`${where.rel} isn't a file.`);
      if (line !== undefined) {
        const count = await lineCount(where.abs, info.size);
        const last = endLine ?? line;
        if (count !== null && last > count)
          return refused(`${where.rel} has ${count} lines; line ${last} is past its end.`);
      }
      return ok(
        `Shown to the user as a button: Open ${where.rel}${lines(line, endLine)}. ${NOTHING_OPENS}`,
      );
    } catch (err) {
      return problem(err, rel);
    }
  };

  const suggestDiff = async (a: {
    path: string;
    source?: 'edited' | 'sinceStart';
  }): Promise<Result> => {
    // A line written into the path: the file's changes (the card opens the same).
    const rel = await relative(lineSuffix(a.path)?.path ?? a.path);
    if (typeof rel !== 'string') return rel;
    try {
      // A deleted file still has changes to show: only its folder must be there.
      const where = await resolveInProject(deps.cwd, rel, { platform, allowMissing: true });
      if (where.exists && (await stat(where.abs)).isDirectory())
        return refused(`${where.rel} is a folder. Suggest a file in it.`);
      return ok(
        `Shown to the user as a button: Open the changes to ${where.rel}. ${NOTHING_OPENS}`,
      );
    } catch (err) {
      return problem(err, rel);
    }
  };

  const openTabs = (): Promise<Result> => {
    const paths = [...new Set(deps.openTabs())].sort();
    return Promise.resolve(
      ok(
        paths.length === 0
          ? 'No files of this chat are open in Threadgarden.'
          : ['Open in Threadgarden:', ...paths].join('\n'),
      ),
    );
  };

  // ── the Processes panel ──────────────────────────────────────────────────

  /** A refusal with the service's own words (e.g. "Stop dev first."). */
  const refusedBy = (err: unknown): Result => {
    if (err instanceof ServiceError) return refused(err.message);
    throw err;
  };

  const savedOf = (l: ProcessList): SavedCommand[] =>
    l.entries.filter((e): e is SavedCommand => e.kind === 'saved');

  /** The file a scanned script of this name comes from, if any. */
  const scannedFile = (l: ProcessList, name: string): string | undefined =>
    l.entries.find(
      (e): e is Extract<ProcessList['entries'][number], { kind: 'script' }> =>
        e.kind === 'script' && e.name === name,
    )?.file;

  const staysText = (name: string, file: string): string =>
    `${name} comes from ${file}. Threadgarden never changes the project's files, so it stays.`;

  const listProcesses = async (): Promise<Result> => {
    const p = deps.processes;
    if (!p) return refused(NOT_HERE_PROCESSES);
    if (p.agent?.enabled()) return callProcessTool(deps, 'list_processes', {});
    const l = await p.list();
    const saved = savedOf(l);
    const out: string[] = [
      "Saved commands, in the panel's order (you may add, change, delete and order these):",
    ];
    out.push(...(saved.length ? saved.map((c) => `- ${c.name}: ${c.command}`) : ['(none)']));
    const byFile = new Map<string, string[]>();
    for (const e of l.entries) {
      if (e.kind !== 'script') continue;
      const list = byFile.get(e.file) ?? [];
      list.push(`- ${e.name}: ${e.command}`);
      byFile.set(e.file, list);
    }
    out.push('', "Found in the project's files (they always stay; never changed or deleted):");
    if (byFile.size === 0) out.push('(none)');
    for (const [file, lines] of byFile) out.push(`${file}:`, ...lines);
    const runs = l.runs.map(
      (r) =>
        `- ${r.name}${r.folder ? ` (in ${r.folder})` : ''}: ${r.state === 'ended' ? 'finished' : r.state}`,
    );
    out.push('', 'Running and finished:', ...(runs.length ? runs : ['(none)']));
    return ok(out.join('\n'));
  };

  const saveProcess = async (a: {
    name: string;
    command: string;
    replace?: boolean;
  }): Promise<Result> => {
    const p = deps.processes;
    if (!p) return refused(NOT_HERE_PROCESSES);
    const name = a.name.trim();
    const command = a.command.trim();
    if (name === '' || command === '') return refused('Give a name and a command.');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) return refused('A name is one line of plain text.');
    const same = savedOf(await p.list()).find((c) => c.name === name);
    if (same && a.replace !== true) {
      return refused(
        `${name} is already a saved command (${same.command}). Pass replace: true to change it.`,
      );
    }
    try {
      const c = p.save({ ...(same ? { id: same.id } : {}), name, command });
      return ok(`Saved ${c.name}: ${c.command}. It shows in the Processes panel; nothing was run.`);
    } catch (err) {
      return refusedBy(err);
    }
  };

  const deleteProcess = async (a: { name: string }): Promise<Result> => {
    const p = deps.processes;
    if (!p) return refused(NOT_HERE_PROCESSES);
    const name = a.name.trim();
    const l = await p.list();
    const c = savedOf(l).find((x) => x.name === name);
    if (!c) {
      const file = scannedFile(l, name);
      return refused(file ? staysText(name, file) : `No saved command is named ${name}.`);
    }
    try {
      p.remove(c.id);
      return ok(`Deleted the saved command ${name}.`);
    } catch (err) {
      return refusedBy(err);
    }
  };

  const orderProcesses = async (a: { names: string[] }): Promise<Result> => {
    const p = deps.processes;
    if (!p) return refused(NOT_HERE_PROCESSES);
    const names = a.names.map((n) => n.trim());
    const l = await p.list();
    const saved = savedOf(l);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) return refused(`${name} is named twice. Nothing changed.`);
      seen.add(name);
      const c = saved.find((x) => x.name === name);
      if (!c) {
        const file = scannedFile(l, name);
        return refused(
          file
            ? `${name} comes from ${file}: only saved commands can be ordered. Nothing changed.`
            : `No saved command is named ${name}. Nothing changed.`,
        );
      }
      ids.push(c.id);
    }
    try {
      p.order(ids);
    } catch (err) {
      return refusedBy(err);
    }
    const now = savedOf(await p.list()).map((c) => c.name);
    return ok(`The saved commands now go: ${now.join(', ')}.`);
  };

  // ── follow-ups ───────────────────────────────────────────────────────────

  const scheduleFollowup = (a: { message: string; minutes: number }): Promise<Result> => {
    const f = deps.followUps;
    if (!f) return Promise.resolve(refused(NOT_HERE_FOLLOWUPS));
    const text = a.message.trim();
    if (text === '') return Promise.resolve(refused('Write the message to send.'));
    const minutes = Math.round(a.minutes);
    if (!(minutes >= FOLLOWUP_MIN_MINUTES && minutes <= FOLLOWUP_MAX_MINUTES)) {
      return Promise.resolve(
        refused(`minutes must be from ${FOLLOWUP_MIN_MINUTES} to ${FOLLOWUP_MAX_MINUTES}.`),
      );
    }
    if (f.pending() >= FOLLOWUPS_MAX_PENDING) {
      return Promise.resolve(
        refused(
          `This chat already has ${FOLLOWUPS_MAX_PENDING} scheduled messages waiting. ` +
            'Wait for one to send, or ask the user to cancel one.',
        ),
      );
    }
    const sendAt = (deps.now ?? Date.now)() + minutes * 60_000;
    try {
      f.schedule(text, sendAt);
    } catch (err) {
      return Promise.resolve(refusedBy(err));
    }
    return Promise.resolve(
      ok(
        `Scheduled to send in this chat in ${duration(minutes)}, at ${localTime(sendAt)} on this machine's clock. ` +
          "It shows in the chat's scheduled messages, where the user can change it, send it now or cancel it.",
      ),
    );
  };

  return {
    suggestOpen,
    suggestDiff,
    openTabs,
    listProcesses,
    saveProcess,
    deleteProcess,
    orderProcesses,
    scheduleFollowup,
  };
};

/** Read-only and closed-world: they look at nothing outside the folder and change nothing. */
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
/** They change Threadgarden's own lists, never a file: they ask first. */
const CHANGES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/**
 * A plan may wait for the owner for days. The SDK calls its default limit
 * effectively unbounded, but the user's `MCP_TOOL_TIMEOUT` can cut it short.
 */
const TOOL_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

/** The signal Claude Code cancels a tool call with. */
const signalOf = (extra: unknown): AbortSignal | undefined =>
  extra && typeof extra === 'object' && 'signal' in extra && extra.signal instanceof AbortSignal
    ? extra.signal
    : undefined;

/**
 * The `threadgarden` SDK server for one process (a server instance serves one
 * connection, so each start makes its own). Its tools are always loaded: a few
 * small ones, never worth a tool search.
 */
export const createTgServer = (deps: TgToolDeps) => {
  const h = tgHandlers(deps);
  const line = z.number().int().min(1);
  return createSdkMcpServer({
    name: TG_SERVER,
    version: '1.0.0',
    alwaysLoad: true,
    // One limit for the whole server, so only where a call waits for the owner.
    ...(deps.threads && deps.threadGuard ? { timeout: TOOL_TIMEOUT_MS } : {}),
    tools: [
      tool(
        'suggest_open',
        'Show the user a button that opens a file of this chat in Threadgarden, scrolled to ' +
          'the lines given and with them highlighted. Nothing opens unless the user clicks it. ' +
          "Use it to point at code you're talking about.",
        {
          path: z
            .string()
            .describe('The file, relative to the working folder (or absolute inside it).'),
          line: line.optional().describe('The first line to show (1-based).'),
          endLine: line.optional().describe('The last line to highlight.'),
          reason: z.string().max(300).optional().describe('One short line on why to look.'),
        },
        (a) => h.suggestOpen(a),
        { annotations: ANNOTATIONS },
      ),
      tool(
        'suggest_diff',
        'Show the user a button that opens what changed in a file of this chat. Nothing opens ' +
          'unless the user clicks it.',
        {
          path: z
            .string()
            .describe('The file, relative to the working folder (or absolute inside it).'),
          source: z
            .enum(['edited', 'sinceStart'])
            .optional()
            .describe(
              "edited (default): the file against before this chat's first edit to it. " +
                'sinceStart: against the commit the chat started at.',
            ),
          reason: z.string().max(300).optional().describe('One short line on why to look.'),
        },
        (a) => h.suggestDiff(a),
        { annotations: ANNOTATIONS },
      ),
      tool(
        'open_tabs',
        "List the paths of this chat's files the user has open in Threadgarden (paths only).",
        {},
        () => h.openTabs(),
        { annotations: ANNOTATIONS },
      ),
      tool(
        'list_processes',
        "List what this chat's Processes panel holds: the saved commands in their order, the " +
          "scripts found in the project's files (package.json, Makefile…), and what runs. " +
          'Includes process ids when agent access is on. Never includes output.',
        {},
        () => h.listProcesses(),
        { annotations: ANNOTATIONS },
      ),
      ...(deps.processes?.agent && deps.processGuard
        ? PROCESS_ACTIONS.map((name) =>
            tool(
              name,
              PROCESS_DESCRIPTIONS[name],
              PROCESS_INPUT,
              (args, extra) => callProcessTool(deps, name, args, signalOf(extra)),
              {
                annotations: {
                  readOnlyHint: name === 'process_output',
                  destructiveHint: name !== 'process_output',
                  openWorldHint: true,
                },
              },
            ),
          )
        : []),
      ...(deps.threads && deps.threadGuard
        ? THREAD_TOOLS.map((name) => {
            const reads = name === 'list_threads' || name === 'read_thread';
            return tool(
              name,
              THREAD_DESCRIPTIONS[name],
              // The server takes a whole schema as well as its shape, and only a whole
              // one can refuse extra keys.
              THREAD_INPUT[name] as unknown as AnyZodRawShape,
              (args, extra) => callThreadTool(deps, name, args, signalOf(extra)),
              {
                // Destructive: Auto mode then leaves the approval to the handler too.
                annotations: {
                  readOnlyHint: reads,
                  destructiveHint: !reads,
                  openWorldHint: !reads,
                },
              },
            );
          })
        : []),
      tool(
        'save_process',
        "Add a saved command to this chat's Processes panel (a name and the command line it " +
          'runs in the chat folder), or with replace: true change the one of that name. It ' +
          'is only saved, never run. To keep a script from package.json at hand, save it as ' +
          'a command.',
        {
          name: z.string().max(PROCESS_NAME_MAX).describe('A short name, unique in the panel.'),
          command: z.string().max(SHELL_COMMAND_MAX).describe('The command line it runs.'),
          replace: z
            .boolean()
            .optional()
            .describe('Change the saved command of that name instead of refusing.'),
        },
        (a) => h.saveProcess(a),
        { annotations: CHANGES },
      ),
      tool(
        'delete_process',
        "Delete a saved command from this chat's Processes panel. Only saved commands: the " +
          "scripts found in the project's files are never deleted.",
        { name: z.string().max(PROCESS_NAME_MAX).describe('The saved command to delete.') },
        (a) => h.deleteProcess(a),
        { annotations: { ...CHANGES, destructiveHint: true } },
      ),
      tool(
        'order_processes',
        "Set the order of the saved commands in this chat's Processes panel. The names given " +
          'come first, in that order; the others follow as they were.',
        {
          names: z
            .array(z.string().max(PROCESS_NAME_MAX))
            .min(1)
            .max(200)
            .describe('Saved command names, first to last.'),
        },
        (a) => h.orderProcesses(a),
        { annotations: CHANGES },
      ),
      tool(
        'schedule_followup',
        'Schedule a message to be sent in this chat later, as if the user sent it: use it to ' +
          'come back to something (check a build, a deploy). Write it as a note to yourself. ' +
          'The user sees it in the chat and can change or cancel it.',
        {
          message: z.string().max(10_000).describe('What to send.'),
          minutes: z
            .number()
            .int()
            .min(FOLLOWUP_MIN_MINUTES)
            .max(FOLLOWUP_MAX_MINUTES)
            .describe('How many minutes from now (1 to 10080, a week).'),
        },
        (a) => h.scheduleFollowup(a),
        { annotations: CHANGES },
      ),
    ],
  });
};
