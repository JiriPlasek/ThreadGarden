/**
 * Claude in Threadgarden (spec "Claude in Threadgarden"): what a chat
 * Threadgarden runs is told about where it runs, and the in-process MCP
 * server `threadgarden` the Agent SDK hands its process.
 *
 * The tools only point: `suggest_open` and `suggest_diff` are shown in the
 * chat as a card the user may click (the desktop renders the tool call; no
 * transcript item of their own), `open_tabs` names the chat's files open in
 * Threadgarden (paths only, never their text or selection). Nothing opens,
 * and nothing of the editor reaches Claude, without the user doing it. Paths
 * are checked like `files.*` (inside the chat's folder, symlinks resolved).
 * They change nothing, so they run without a permission prompt.
 *
 * Codex chats get the same text without the tools as developer instructions:
 * its app-server takes MCP servers per thread only as processes or URLs it
 * starts itself, not as an in-process server (docs/architecture.md).
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { FILE_TEXT_MAX, FILES_ERRORS } from '@threadgarden/protocol';
import { z } from 'zod';
import { ServiceError } from '../errors.js';
import { resolveInProject, transcriptRel } from '../files/project-path.js';

/**
 * Threadgarden's own server. Not `threadgarden`: a project's `.mcp.json` may
 * well use that name, and an SDK server of the same name would hide it.
 */
export const TG_SERVER = 'threadgarden_app';
const PREFIX = `mcp__${TG_SERVER}__`;
/** The tools' names as Claude Code calls them (and as `allowedTools` lists them). */
export const TG_TOOL_NAMES = [
  `${PREFIX}suggest_open`,
  `${PREFIX}suggest_diff`,
  `${PREFIX}open_tabs`,
] as const;

const TOOL_SET: ReadonlySet<string> = new Set(TG_TOOL_NAMES);

/**
 * One of Threadgarden's own three tools, by its exact name: a project server
 * named `threadgarden_app__x` makes names that start the same.
 */
export const isThreadgardenTool = (name: string): boolean => TOOL_SET.has(name);

const LINKS =
  'When you mention a file, write its path relative to the working folder, with a line or ' +
  'lines where it helps (src/app.ts:42 or src/app.ts:42-50): Threadgarden turns these into ' +
  'links the user can click. Always write the full path from the working folder, even ' +
  'right after naming a folder. The user may send you lines from a file as a quoted block ' +
  'headed by its path and lines.';

/** Appended to Claude Code's own system prompt (the `claude_code` preset's `append`). */
export const CLAUDE_APPEND =
  'You are running inside Threadgarden, an app where the user reads this chat with its ' +
  'files open in tabs beside it. To point the user at a file, use the threadgarden tools: ' +
  'suggest_open shows a button that opens a file at the lines you give, suggest_diff one ' +
  'that opens what changed in a file. Nothing opens unless the user clicks it. open_tabs ' +
  `lists the files the user has open. ${LINKS}`;

/** A Codex chat's developer instructions (no tools there). */
export const CODEX_INSTRUCTIONS =
  'You are running inside Threadgarden, an app where the user reads this chat with its ' +
  `files open in tabs beside it. ${LINKS}`;

/** What a chat's tools may know of Threadgarden: the paths its connections have open. */
export type ThreadgardenContext = { openTabs(): readonly string[] };

export type TgToolDeps = ThreadgardenContext & {
  /** The chat's folder. */
  cwd: string;
  platform?: NodeJS.Platform;
  /** Tests: how a path's real name is looked up (default `fs.realpath`). */
  realpath?: (p: string) => Promise<string>;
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

  return { suggestOpen, suggestDiff, openTabs };
};

/** Read-only and closed-world: they look at nothing outside the folder and change nothing. */
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/**
 * The `threadgarden` SDK server for one process (a server instance serves one
 * connection, so each start makes its own). Its tools are always loaded: three
 * small ones, never worth a tool search.
 */
export const createTgServer = (deps: TgToolDeps) => {
  const h = tgHandlers(deps);
  const line = z.number().int().min(1);
  return createSdkMcpServer({
    name: TG_SERVER,
    version: '1.0.0',
    alwaysLoad: true,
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
    ],
  });
};
