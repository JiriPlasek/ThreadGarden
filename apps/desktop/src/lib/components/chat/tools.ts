import { computeDiff, type Diff } from './diff';
import type { ToolCallItem } from './rows';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** One-line JSON, cut at `max` characters. */
export const compactJson = (v: unknown, max = 200): string => {
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** Indented JSON for the raw views (never throws: cycles and BigInts degrade to text). */
export const prettyJson = (v: unknown): string => {
  try {
    return (
      JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2) ??
      String(v)
    );
  } catch {
    return String(v);
  }
};

const firstLine = (s: string): string => {
  const line = s.split('\n', 1)[0] ?? '';
  return line.length < s.length ? `${line} …` : line;
};

const nonEmptyLines = (s: string | undefined): number =>
  s ? s.split('\n').filter((l) => l.trim() !== '').length : 0;

/** "N things" from a Grep/Glob result ("Found 3 files", "No files found", or one per line). */
const resultCount = (item: ToolCallItem, noun: string): string | undefined => {
  if (item.status !== 'ok' || item.resultText === undefined) return undefined;
  const t = item.resultText.trim();
  const found = /^Found (\d+) (\w+)/.exec(t);
  if (found) return `${found[1]} ${found[2]}`;
  if (/^No (files|matches) found/i.test(t)) return `0 ${noun}s`;
  const n = nonEmptyLines(t);
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
};

export type EditPair = { oldText: string; newText: string };

/** The before/after pairs an editing tool call carries (Edit, MultiEdit, Write). */
export const editPairs = (item: ToolCallItem): EditPair[] | null => {
  const input = rec(item.input);
  if (item.name === 'Edit')
    return [{ oldText: str(input.old_string), newText: str(input.new_string) }];
  if (item.name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits.map((e) => ({
      oldText: str(rec(e).old_string),
      newText: str(rec(e).new_string),
    }));
  }
  if (item.name === 'Write') return [{ oldText: '', newText: str(input.content) }];
  return null;
};

export type EditDiff = EditPair & { diff: Diff };

const DIFF_CACHE_SIZE = 200;
/** Last computed diffs per item id; reused while the item's edit text is unchanged. */
const diffCache = new Map<string, EditDiff[]>();

const samePairs = (a: readonly EditPair[], b: readonly EditPair[]): boolean =>
  a.length === b.length &&
  a.every((p, i) => p.oldText === b[i]!.oldText && p.newText === b[i]!.newText);

/**
 * The diffs of an editing tool call, computed once per item id and content
 * (the collapsed row's stats and the expanded DiffView share them).
 */
export const editDiffs = (item: ToolCallItem): EditDiff[] | null => {
  const pairs = editPairs(item);
  if (!pairs) return null;
  const key = `${item.name}:${item.id}`;
  const hit = diffCache.get(key);
  if (hit && samePairs(hit, pairs)) return hit;
  const diffs = pairs.map((p) => ({ ...p, diff: computeDiff(p.oldText, p.newText) }));
  diffCache.delete(key);
  diffCache.set(key, diffs);
  if (diffCache.size > DIFF_CACHE_SIZE) diffCache.delete(diffCache.keys().next().value as string);
  return diffs;
};

export type ToolSummary = {
  /** The tool name as shown. */
  verb: string;
  /** What it acted on: a path, command, pattern, URL, description… */
  target: string;
  /** Short trailing facts (count, exit status, diff stats). */
  detail?: string;
  /** Diff stats for editing tools. */
  stats?: { added: number; removed: number };
};

const exitStatus = (item: ToolCallItem, input: Rec): string | undefined => {
  if (item.status === 'running') return undefined;
  if (item.status === 'error') {
    const code = /exit code (\d+)/i.exec(item.resultText ?? '');
    return code ? `exit ${code[1]}` : 'error';
  }
  return input.run_in_background === true ? 'in background' : 'exit 0';
};

/**
 * The collapsed one-liner for a tool call (spec §6.4: "Bash · npm test · exit 0").
 * `stats: false` skips diffing edits (previews that only need the target).
 */
/** A follow-up's distance: "20 min", "2 h 5 min", "7 days", "1 day 3 h". */
const followupSpan = (m: number): string => {
  const days = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const min = m % 60;
  return (
    [
      days ? `${days} ${days === 1 ? 'day' : 'days'}` : '',
      h ? `${h} h` : '',
      min ? `${min} min` : '',
    ]
      .filter(Boolean)
      .join(' ') || '0 min'
  );
};

export const summarize = (
  item: ToolCallItem,
  opts: {
    stats?: boolean;
    /** Names a to-do task a TaskUpdate or TaskGet call gives only by id. */
    taskSubject?: (taskId: string) => string | undefined;
  } = {},
): ToolSummary => {
  const input = rec(item.input);
  switch (item.name) {
    case 'Read': {
      const range =
        typeof input.offset === 'number' || typeof input.limit === 'number'
          ? `from line ${Number(input.offset ?? 1)}`
          : undefined;
      return { verb: 'Read', target: str(input.file_path) || str(input.path), detail: range };
    }
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      const target = str(input.file_path);
      if (opts.stats === false) return { verb: item.name, target };
      let added = 0;
      let removed = 0;
      for (const { diff } of editDiffs(item) ?? []) {
        added += diff.added;
        removed += diff.removed;
      }
      return { verb: item.name, target, stats: { added, removed } };
    }
    case 'NotebookEdit':
      return { verb: 'NotebookEdit', target: str(input.notebook_path) };
    case 'Bash':
      return {
        verb: 'Bash',
        target: firstLine(str(input.command)),
        detail: exitStatus(item, input),
      };
    case 'Grep': {
      const where = str(input.glob) || str(input.path);
      const count = resultCount(item, 'match');
      return {
        verb: 'Grep',
        target: str(input.pattern),
        detail: [where && `in ${where}`, count].filter(Boolean).join(' · ') || undefined,
      };
    }
    case 'Glob':
      return { verb: 'Glob', target: str(input.pattern), detail: resultCount(item, 'file') };
    case 'WebFetch':
      return { verb: 'WebFetch', target: str(input.url) };
    case 'WebSearch':
      return { verb: 'WebSearch', target: str(input.query) };
    case 'Agent':
    case 'Task':
      return {
        verb: item.name,
        target: str(input.description) || firstLine(str(input.prompt)),
        detail: str(input.subagent_type) || undefined,
      };
    case 'TodoWrite':
      return {
        verb: 'TodoWrite',
        target: Array.isArray(input.todos)
          ? `${input.todos.length} todos`
          : compactJson(item.input),
      };
    case 'TaskCreate': {
      const id = /^Task #(\S+) created/.exec(item.resultText ?? '')?.[1];
      return { verb: 'Add task', target: str(input.subject), detail: id && `#${id}` };
    }
    case 'TaskUpdate': {
      const id = typeof input.taskId === 'number' ? String(input.taskId) : str(input.taskId);
      const verb =
        {
          in_progress: 'Start task',
          completed: 'Finish task',
          deleted: 'Delete task',
          pending: 'Reopen task',
        }[str(input.status)] ?? 'Change task';
      const blockedBy = Array.isArray(input.addBlockedBy) ? input.addBlockedBy.map(String) : [];
      const subject = str(input.subject) || (id ? opts.taskSubject?.(id) : undefined) || '';
      return {
        verb,
        target: [id && `#${id}`, subject].filter((s) => s !== '').join(' '),
        detail:
          blockedBy.length > 0 ? `after ${blockedBy.map((b) => `#${b}`).join(', ')}` : undefined,
      };
    }
    case 'TaskList': {
      const n = nonEmptyLines(item.status === 'ok' ? item.resultText : undefined);
      return {
        verb: 'Read tasks',
        target: '',
        detail:
          item.status !== 'ok'
            ? undefined
            : /^No tasks/i.test(item.resultText ?? '')
              ? '0 tasks'
              : `${n} ${n === 1 ? 'task' : 'tasks'}`,
      };
    }
    case 'TaskGet': {
      const id = typeof input.taskId === 'number' ? String(input.taskId) : str(input.taskId);
      const subject = id ? opts.taskSubject?.(id) : undefined;
      return {
        verb: 'Read task',
        target: [id && `#${id}`, subject ?? ''].filter(Boolean).join(' '),
      };
    }
    case 'mcp__threadgarden_app__open_tabs':
      return { verb: 'Open tabs', target: '', detail: 'which files you have open' };
    case 'mcp__threadgarden_app__list_processes':
      return { verb: 'Processes', target: '', detail: 'what the Processes panel holds' };
    case 'mcp__threadgarden_app__start_process':
    case 'mcp__threadgarden_app__stop_process':
    case 'mcp__threadgarden_app__restart_process':
    case 'mcp__threadgarden_app__process_output': {
      const verb = {
        mcp__threadgarden_app__start_process: 'Start process',
        mcp__threadgarden_app__stop_process: 'Stop process',
        mcp__threadgarden_app__restart_process: 'Restart process',
        mcp__threadgarden_app__process_output: 'Read process output',
      }[item.name];
      const name = str(input.name) || str(input.id);
      const command = str(input.command);
      const limit = typeof input.maxChars === 'number' ? `Last ${input.maxChars} characters` : '';
      const detail = [str(input.cwd), limit].filter(Boolean).join(' · ');
      return {
        verb,
        target: command ? `${name}: ${command}` : name,
        ...(detail ? { detail } : {}),
      };
    }
    case 'mcp__threadgarden_app__save_process':
      return {
        verb: input.replace === true ? 'Change process' : 'Save process',
        target: `${str(input.name)}: ${str(input.command)}`,
      };
    case 'mcp__threadgarden_app__delete_process':
      return { verb: 'Delete process', target: str(input.name) };
    case 'mcp__threadgarden_app__order_processes':
      return {
        verb: 'Order processes',
        target: Array.isArray(input.names) ? input.names.map(str).join(', ') : '',
      };
    case 'mcp__threadgarden_app__schedule_followup': {
      const m = typeof input.minutes === 'number' ? Math.round(input.minutes) : null;
      const span = m === null ? undefined : `in ${followupSpan(m)}`;
      return {
        verb: 'Schedule follow-up',
        target: firstLine(str(input.message)),
        ...(span ? { detail: span } : {}),
      };
    }
    default:
      return { verb: item.name, target: compactJson(item.input) };
  }
};

// ── Claude in Threadgarden ────────────────────────────────────────────────

const TG = 'mcp__threadgarden_app__';
export const SUGGEST_OPEN = `${TG}suggest_open`;
export const SUGGEST_DIFF = `${TG}suggest_diff`;
export const OPEN_TABS = `${TG}open_tabs`;

/** What a `suggest_open` / `suggest_diff` card shows and opens. */
export type Suggestion = {
  kind: 'file' | 'diff';
  /** Inside the chat's folder; null when the path isn't (the card then opens nothing). */
  path: string | null;
  /** The path as Claude gave it, for a card that opens nothing. */
  given: string;
  line?: number;
  endLine?: number;
  source: 'edited' | 'sinceStart';
  reason: string;
};

/**
 * The path the service accepted, from its answer ("Shown to the user as a
 * button: Open src/a.ts:12. …"): it compared the folder by its real path too,
 * which the app can't (a symlinked folder, macOS's `/private/var`).
 */
const acceptedPath = (item: ToolCallItem): string | null => {
  if (item.status !== 'ok' || typeof item.resultText !== 'string') return null;
  const m =
    /^Shown to the user as a button: Open (?:the changes to (.+)|(.+?)(?::\d+(?:-\d+)?)?)\. It opens only if they click it\.$/.exec(
      item.resultText,
    );
  return m?.[1] ?? m?.[2] ?? null;
};

const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined;

/**
 * The card a Threadgarden suggestion tool call shows (rendered from its input:
 * no transcript item of its own), or null for any other call. `toPath` takes
 * Claude's path into the chat's folder (`projectPath`).
 */
export const suggestionOf = (
  item: ToolCallItem,
  toPath: (raw: string) => string | null,
): Suggestion | null => {
  if (item.name !== SUGGEST_OPEN && item.name !== SUGGEST_DIFF) return null;
  const input = rec(item.input);
  let given = str(input.path).trim();
  if (!given) return null;
  let line = positive(input.line);
  let endLine = positive(input.endLine);
  // `src/a.ts:12` written into the path, as the tool takes it (a diff: its file).
  const suffix = /^(.*?):(\d+)(?:-(\d+))?$/.exec(given);
  if (suffix && suffix[1]!.length > 1 && (item.name === SUGGEST_DIFF || line === undefined)) {
    given = suffix[1]!;
    line = Number(suffix[2]);
    if (suffix[3] !== undefined) endLine = Number(suffix[3]);
  }
  // As the service reads it: only an end line opens at that line.
  if (line === undefined) [line, endLine] = [endLine, undefined];
  else if (endLine !== undefined && endLine <= line) endLine = undefined;
  return {
    kind: item.name === SUGGEST_OPEN ? 'file' : 'diff',
    path: toPath(given) ?? toPath(acceptedPath(item) ?? ''),
    given,
    ...(line === undefined || item.name !== SUGGEST_OPEN ? {} : { line }),
    ...(endLine === undefined || item.name !== SUGGEST_OPEN ? {} : { endLine }),
    source: input.source === 'sinceStart' ? 'sinceStart' : 'edited',
    reason: str(input.reason).trim(),
  };
};

/** "Open src/a.ts:12-14", "Open changes to src/a.ts". */
export const suggestionLabel = (s: Suggestion): string => {
  const path = s.path ?? s.given;
  if (s.kind === 'diff') return `Open changes to ${path}`;
  const lines =
    s.line === undefined ? '' : s.endLine === undefined ? `:${s.line}` : `:${s.line}-${s.endLine}`;
  return `Open ${path}${lines}`;
};

/** Plural label for a run of same-tool calls ("Read 12 files"). */
export const groupLabel = (name: string, count: number): string => {
  const noun: Record<string, [string, string]> = {
    Read: ['file', 'files'],
    Grep: ['search', 'searches'],
    Glob: ['pattern', 'patterns'],
    LS: ['folder', 'folders'],
    WebFetch: ['page', 'pages'],
    WebSearch: ['search', 'searches'],
  };
  const [one, many] = noun[name] ?? ['call', 'calls'];
  return `${name} ${count} ${count === 1 ? one : many}`;
};
