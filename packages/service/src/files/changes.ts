/**
 * `files.changes` and `files.baseline`: what a chat changed, and the earlier
 * version a diff compares with.
 *
 * - **Edited in this chat**: the files of the chat's edit tool calls, its
 *   sub-agents' included (Claude's `Edit`, `MultiEdit`, `Write`,
 *   `NotebookEdit`; Codex's patches, `CodexPatch`), inside the chat's folder,
 *   failed calls and worktree paths left out.
 * - **Changed since this chat started**: in a git repo, everything that differs
 *   from the commit checked out when the service first saw the chat (its
 *   first turn here, or the first `files.changes`), committed or not.
 *
 * A file's baseline for "edited", in order: what the agent recorded as the
 * original (a live tool result's `originalFile`); a snapshot the service took
 * when it saw the edit start in a live turn; the start commit's version
 * (`HEAD` when no start is known); else unknown. "Since start" compares with
 * the start commit.
 *
 * A file back to its baseline isn't "edited", and a new file deleted again
 * isn't either. "Back" is what git would call unchanged where it can:
 *
 * - against the start commit: the file, cleaned as `git add` would (line
 *   endings, filters), is the commit's blob (`git hash-object`, one run for
 *   every file), the same rule "since start" follows;
 * - against a snapshot: the same bytes;
 * - against the agent's record (`originalFile`, which may have lost the
 *   file's CRs): the same bytes, or, both UTF-8 text, the same once every
 *   CRLF (or lone CR) is read as LF. A file that isn't valid UTF-8 is
 *   compared byte for byte (read as text, its bad bytes would all look alike).
 *
 * A file whose baseline is unknown, or that is too large to compare
 * (`FILE_TEXT_MAX`), stays listed. Recorded baselines are compared by size
 * first and read from the database only then; an answer is kept while the
 * file's size and times stay the same.
 */
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  FILES_ERRORS,
  FILE_LIST_MAX,
  FILE_TEXT_MAX,
  type BaselineSource,
  type ChangedFile,
  type FileBaseline,
  type FileChanges,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { decode } from './content.js';
import { GitError, runGit, zFields, type GitRunner } from './git.js';
import { mapLimited } from './listing.js';
import { fsFailure, relSegments, resolveInProject, transcriptRel } from './project-path.js';
import type { BaselineInfo, BaselineRow, FilesStore } from './store.js';

/** Sub-agent transcripts read for one chat at most. */
const MAX_AGENTS = 200;
/** Sub-agent transcripts read at once. */
const AGENTS_AT_ONCE = 2;
/** Baselines one chat keeps at most. */
const MAX_BASELINES = 5000;
/** Bytes of baselines one chat keeps at most. */
const MAX_BASELINE_BYTES = 200 * 1024 * 1024;
/** Chats whose "edited" list is kept, the most recently asked. */
const EDITED_KEPT = 32;
/** Files stat-ed at once for "since start". */
const STAT_AT_ONCE = 64;
/** "Since start" files looked at (for their times) at most, before the newest are kept. */
const SINCE_SCAN_MAX = 20_000;
/** First live edits of files remembered (across chats). */
const CLAIMS_KEPT = 5000;
/** How long "is this folder a git repo" is taken as known. */
const REPO_TTL_MS = 5_000;
/** Files compared with their baselines at once (each up to `FILE_TEXT_MAX`). */
const COMPARE_AT_ONCE = 4;
/** "Is it back to its baseline" answers kept (across chats). */
const SAME_KEPT = 5000;
/**
 * A file changed this recently may change again within its time's
 * resolution, with the same size: its answer isn't kept.
 */
const RACY_MS = 3_000;

/** A file's version before the chat's first edit of it, as far as "edited" needs it. */
type Before =
  | { kind: 'unknown' }
  | { kind: 'absent' }
  /** Recorded in the database, `size` bytes (read only when needed). */
  | { kind: 'row'; key: string; size: number; record: boolean; tag: string }
  /** The blob `oid` in `commit`. */
  | { kind: 'git'; commit: string; oid: string };

const toLf = (s: string): string => s.replace(/\r\n?/g, '\n');

/**
 * `now` is `before` again: the same bytes, or (`looseEol`: the agent's
 * record) both valid UTF-8 text, the same once line breaks are read as LF.
 */
const sameContent = (now: Buffer, before: Buffer, looseEol: boolean): boolean => {
  if (now.equals(before)) return true;
  if (!looseEol) return false;
  const a = decode(now);
  const b = decode(before);
  return (
    a.kind === 'text' &&
    b.kind === 'text' &&
    !a.lossy &&
    !b.lossy &&
    toLf(a.content) === toLf(b.content)
  );
};

/** Where a chat's transcripts come from (the agent adapter in the service). */
export type Transcripts = {
  /** The chat's own transcript (SDK messages, oldest first). */
  main(sessionId: string): Promise<unknown[]>;
  /** Sub-agents known beyond those the transcript names (Claude's `subagents` folder). */
  listAgents?(sessionId: string): Promise<string[]>;
  agent?(sessionId: string, agentId: string): Promise<unknown[]>;
  /** The folder the transcript says the chat ran in (a moved chat's old folder). */
  recordedCwd?(sessionId: string): Promise<string | undefined>;
};

export type EditOp = {
  toolUseId: string;
  /** As recorded: absolute, or relative to the chat's folder. */
  path: string;
  /** `write`: a whole file (may be new); `add`/`delete`: Codex says so. */
  op: 'edit' | 'write' | 'add' | 'delete';
  at: number;
  /** The call reported an error: the file wasn't changed. */
  failed: boolean;
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const CLAUDE_EDITS: Record<string, { key: string; op: EditOp['op'] }> = {
  Edit: { key: 'file_path', op: 'edit' },
  MultiEdit: { key: 'file_path', op: 'edit' },
  Write: { key: 'file_path', op: 'write' },
  NotebookEdit: { key: 'notebook_path', op: 'edit' },
};
/** Codex's file change items, as the Codex adapter names them. */
const CODEX_PATCH = 'CodexPatch';
/** An Agent call's result names its agent in a trailer (history has no `tool_use_result`). */
const AGENT_TRAILER = /(?:^|\n)agentId:\s*([a-zA-Z0-9_-]+)\s*\(for resuming/;

const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c) => (isRec(c) ? str(c.text) : '')).join('\n')
      : '';

/** The changes of one Codex patch item (`changes` as a list, or a map by path). */
const codexChanges = (input: Rec): { path: string; kind: string; movePath: string }[] => {
  const list: { path: string; kind: string; movePath: string }[] = [];
  const add = (p: string, k: unknown): void => {
    const kind = typeof k === 'string' ? k : isRec(k) ? str(k.type) : '';
    const movePath = isRec(k) ? str(k.move_path) || str(k.movePath) : '';
    if (p) list.push({ path: p, kind, movePath });
  };
  if (Array.isArray(input.changes)) {
    for (const c of input.changes) if (isRec(c)) add(str(c.path), c.kind ?? c.type);
  } else if (isRec(input.changes)) {
    for (const [p, c] of Object.entries(input.changes)) add(p, isRec(c) ? (c.kind ?? c.type) : c);
  }
  return list;
};

/**
 * The edit calls in a transcript, oldest first, and the sub-agents it names
 * (an Agent call's result, a Codex spawn's receivers).
 */
export const editsIn = (messages: readonly unknown[]): { edits: EditOp[]; agentIds: string[] } => {
  const edits: EditOp[] = [];
  const agentIds = new Set<string>();
  const names = new Map<string, string>();
  const failed = new Set<string>();
  for (const m of messages) {
    if (!isRec(m)) continue;
    const at = Date.parse(str(m.timestamp));
    const content = isRec(m.message) ? m.message.content : undefined;
    if (!Array.isArray(content)) continue;
    if (m.type === 'assistant') {
      for (const b of content) {
        if (!isRec(b) || b.type !== 'tool_use') continue;
        const id = str(b.id);
        const name = str(b.name);
        names.set(id, name);
        const input = isRec(b.input) ? b.input : {};
        const claude = CLAUDE_EDITS[name];
        const push = (p: string, op: EditOp['op']): void => {
          if (p)
            edits.push({
              toolUseId: id,
              path: p,
              op,
              at: Number.isNaN(at) ? 0 : at,
              failed: false,
            });
        };
        if (claude) push(str(input[claude.key]), claude.op);
        else if (name === CODEX_PATCH) {
          for (const c of codexChanges(input)) {
            if (c.kind === 'add') push(c.path, 'add');
            else if (c.kind === 'delete') push(c.path, 'delete');
            else if (c.movePath) {
              push(c.path, 'delete');
              push(c.movePath, 'add');
            } else push(c.path, 'edit');
          }
        } else if (Array.isArray(input.receiverThreadIds)) {
          for (const r of input.receiverThreadIds) if (typeof r === 'string' && r) agentIds.add(r);
        }
      }
    } else if (m.type === 'user') {
      const reported = isRec(m.tool_use_result) ? str(m.tool_use_result.agentId) : '';
      if (reported) agentIds.add(reported);
      for (const b of content) {
        if (!isRec(b) || b.type !== 'tool_result') continue;
        const id = str(b.tool_use_id);
        if (b.is_error === true) failed.add(id);
        const name = names.get(id);
        if (name === 'Agent' || name === 'Task') {
          const trailer = AGENT_TRAILER.exec(resultText(b.content))?.[1];
          if (trailer) agentIds.add(trailer);
        }
      }
    }
  }
  for (const e of edits) e.failed = failed.has(e.toolUseId);
  return { edits, agentIds: [...agentIds] };
};

const foldsCase = (platform: NodeJS.Platform): boolean =>
  platform === 'win32' || platform === 'darwin';

/** Worktrees Claude Code makes for its sub-agents. */
const WORKTREES = '.claude/worktrees/';

type FileOps = { rel: string; first: EditOp['op']; last: EditOp['op']; at: number };

export type ChatFilesDeps = {
  store: FilesStore;
  transcripts: Transcripts;
  now(): number;
  git?: GitRunner;
  /**
   * Changes whenever the chat's transcript may have (its index time, a live
   * chat's event count): "edited" is read again only then. Undefined: every time.
   */
  revision?(sessionId: string): string | undefined;
  onError?(err: unknown, context: string): void;
  /**
   * A live call that may have made a file in `cwd` (a `Write`, a Codex add or
   * move) has its result: lists of the folder's files are out of date.
   */
  onFileWritten?(cwd: string): void;
  platform?: NodeJS.Platform;
  /** Bytes of baselines a chat keeps (default 200 MB). */
  maxBaselineBytes?: number;
  /** Files a list holds (default `FILE_LIST_MAX`): the newest. */
  listMax?: number;
};

export class ChatFiles {
  private readonly git: GitRunner;
  private readonly platform: NodeJS.Platform;
  private readonly listMax: number;
  private readonly edited = new Map<string, { revision: string; ops: Promise<FileOps[]> }>();
  private readonly starting = new Map<string, Promise<void>>();
  /** Live edit calls seen, by tool use id: their file's key (for the record that follows). */
  private readonly seen = new Map<string, string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly repos = new Map<string, { answer: Promise<boolean>; until: number }>();
  /** Chat folders' real paths, for edits recorded through them (macOS's /private/var). */
  private readonly reals = new Map<string, string>();
  /** Edit calls (and their results) seen live, by chat: "edited" is read again on a new one. */
  private readonly liveEdits = new Map<string, number>();
  /**
   * The first live edit call of each file (by chat and file key): only it
   * takes a snapshot, and only its record is the baseline. A later call's
   * snapshot could run after the first edit and keep its result.
   */
  private readonly firstLive = new Map<string, string>();
  /** Live calls that may make a file, by tool use id: their chat's folder. */
  private readonly making = new Map<string, string>();

  /** Everything under way (git runs, snapshots, start records), for `close`. */
  private readonly running = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly deps: ChatFilesDeps) {
    const git = deps.git ?? runGit;
    // Every git run is tracked: one left running would hold the chat's folder (Windows).
    this.git = (args, cwd, opts) => this.tracked(git(args, cwd, opts));
    this.platform = deps.platform ?? process.platform;
    this.listMax = deps.listMax ?? FILE_LIST_MAX;
  }

  private tracked<T>(p: Promise<T>): Promise<T> {
    this.running.add(p);
    const done = (): void => void this.running.delete(p);
    p.then(done, done);
    return p;
  }

  /** Starts nothing more and waits for what is under way (the service is closing). */
  async close(): Promise<void> {
    this.closed = true;
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private keyOf(rel: string): string {
    return foldsCase(this.platform) ? rel.toLowerCase() : rel;
  }

  private isWorktreePath(rel: string): boolean {
    return this.keyOf(rel).startsWith(this.keyOf(WORKTREES));
  }

  // ── edited in this chat ──────────────────────────────────────────────────

  /** The chat folder by its names: as given, its real path, the folder its transcript recorded. */
  private async roots(sessionId: string, cwd: string): Promise<{ all: string[]; real: string }> {
    const real = await realpath(cwd).catch(() => cwd);
    const recorded = await this.deps.transcripts.recordedCwd?.(sessionId).catch(() => undefined);
    return { all: [...new Set([cwd, real, ...(recorded ? [recorded] : [])])], real };
  }

  /** Every edit call of the chat and its sub-agents, read again when the transcript changed. */
  private async readEdits(sessionId: string): Promise<EditOp[]> {
    const t = this.deps.transcripts;
    const { edits, agentIds } = editsIn(await t.main(sessionId));
    if (!t.agent) return edits;
    const listed = (await t.listAgents?.(sessionId).catch(() => [])) ?? [];
    const queue = [...new Set([...agentIds, ...listed])];
    const done = new Set<string>(queue);
    const all = [...edits];
    let read = 0;
    while (queue.length > 0 && read < MAX_AGENTS) {
      const batch = queue.splice(0, Math.min(AGENTS_AT_ONCE, MAX_AGENTS - read));
      read += batch.length;
      const found = await Promise.all(
        batch.map((id) =>
          t.agent!(sessionId, id).then(
            (m) => editsIn(m),
            (err: unknown) => {
              // A missing or unreadable sub-agent transcript must not hide the rest.
              this.deps.onError?.(err, `files: sub-agent ${id} of ${sessionId}`);
              return { edits: [], agentIds: [] };
            },
          ),
        ),
      );
      for (const f of found) {
        all.push(...f.edits);
        // Codex agents can spawn their own.
        for (const id of f.agentIds) {
          if (done.has(id)) continue;
          done.add(id);
          queue.push(id);
        }
      }
    }
    return all;
  }

  /** Whether `rel` is inside a nested git worktree (a folder whose `.git` file points into `worktrees/`). */
  private async inNestedWorktree(
    root: string,
    rel: string,
    cache: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    const parts = rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      let hit = cache.get(dir);
      if (!hit) {
        hit = readFile(path.join(root, ...dir.split('/'), '.git'), 'utf8').then(
          (text) => /^gitdir:.*[\\/]worktrees[\\/]/m.test(text),
          () => false,
        );
        cache.set(dir, hit);
      }
      if (await hit) return true;
    }
    return false;
  }

  /** Each file the chat edited (inside `cwd`, worktrees left out) with its first and last operation. */
  private fileOps(sessionId: string, cwd: string): Promise<FileOps[]> {
    const outer = this.deps.revision?.(sessionId);
    const revision =
      outer === undefined ? undefined : `${outer}\n${this.liveEdits.get(sessionId) ?? 0}\n${cwd}`;
    const cached = this.edited.get(sessionId);
    if (revision !== undefined && cached?.revision === revision) {
      // The most recently asked stay.
      this.edited.delete(sessionId);
      this.edited.set(sessionId, cached);
      return cached.ops;
    }
    const ops = (async () => {
      const [edits, roots] = await Promise.all([
        this.readEdits(sessionId),
        this.roots(sessionId, cwd),
      ]);
      const byKey = new Map<string, FileOps>();
      // Oldest first, sub-agents' edits among the chat's own: a file's first edit is its first.
      edits.sort((a, b) => a.at - b.at);
      for (const e of edits) {
        if (e.failed) continue;
        const rel = transcriptRel(e.path, roots.all, this.platform);
        if (rel === null || this.isWorktreePath(rel)) continue;
        const key = this.keyOf(rel);
        const known = byKey.get(key);
        if (!known) byKey.set(key, { rel, first: e.op, last: e.op, at: e.at });
        else {
          known.last = e.op;
          known.at = Math.max(known.at, e.at);
        }
      }
      const cache = new Map<string, Promise<boolean>>();
      // The newest when there are more than a list holds.
      const files = [...byKey.values()].sort((a, b) => b.at - a.at).slice(0, this.listMax);
      const nested = await mapLimited(files, STAT_AT_ONCE, (f) =>
        this.inNestedWorktree(roots.real, f.rel, cache),
      );
      return files.filter((_, i) => !nested[i]);
    })();
    if (revision !== undefined) {
      this.edited.delete(sessionId);
      this.edited.set(sessionId, { revision, ops });
      // The least recently asked go.
      for (const id of this.edited.keys()) {
        if (this.edited.size <= EDITED_KEPT) break;
        this.edited.delete(id);
      }
      // A failed read is not kept.
      ops.catch(() => {
        if (this.edited.get(sessionId)?.ops === ops) this.edited.delete(sessionId);
      });
    }
    return ops;
  }

  private async editedFiles(sessionId: string, cwd: string): Promise<ChangedFile[]> {
    const ops = await this.fileOps(sessionId, cwd);
    const root = await realpath(cwd).catch(() => cwd);
    const start = await this.baseCommit(sessionId, cwd);
    // What is recorded, without its content: that is read only for a file that may match it.
    const infos = ops.map((f) => this.deps.store.baselineInfo(sessionId, this.keyOf(f.rel)));
    // With no baseline recorded, the base commit has the file's (unless added).
    const fromGit = ops.filter((f, i) => !infos[i] && f.first !== 'add').map((f) => f.rel);
    const inGit = start ? await this.gitBlobs(cwd, start, fromGit) : null;
    const seen = await mapLimited(ops, STAT_AT_ONCE, (f) =>
      lstat(path.join(root, ...f.rel.split('/'))).catch(() => null),
    );
    const befores = ops.map((f, i) => this.beforeOf(f, infos[i], start, inGit));
    const back = await this.backToBefore(sessionId, cwd, root, ops, seen, befores);
    const out: ChangedFile[] = [];
    ops.forEach((f, i) => {
      const before = befores[i]!;
      // Not there, and not there before either: created and deleted again.
      if (!seen[i]) {
        if (before.kind !== 'absent') out.push({ path: f.rel, change: 'deleted', at: f.at });
      } else if (before.kind === 'absent') out.push({ path: f.rel, change: 'added', at: f.at });
      else if (!back[i]) out.push({ path: f.rel, change: 'modified', at: f.at });
    });
    return out.sort((a, b) => b.at - a.at);
  }

  /** What `f` was before the chat's first edit of it. */
  private beforeOf(
    f: FileOps,
    info: BaselineInfo | undefined,
    start: string | null,
    inGit: Map<string, string | null> | null,
  ): Before {
    if (info) {
      if (info.kind === 'absent') return { kind: 'absent' };
      if (info.size === null) return { kind: 'unknown' };
      const tag = `${info.kind}\0${info.source}\0${info.toolUseId ?? ''}\0${info.at}\0${info.size}`;
      return {
        kind: 'row',
        key: this.keyOf(f.rel),
        size: info.size,
        record: info.source === 'record',
        tag,
      };
    }
    if (f.first === 'add') return { kind: 'absent' };
    const oid = inGit?.get(f.rel);
    if (!start || oid === undefined) return { kind: 'unknown' };
    // Not in git: new when the chat wrote it whole; else it was there, untracked.
    if (oid === null) return f.first === 'write' ? { kind: 'absent' } : { kind: 'unknown' };
    return { kind: 'git', commit: start, oid };
  }

  /** Answers of `backToBefore`, by chat and file: kept while the file's stamp stays. */
  private readonly sameKept = new Map<string, { stamp: string; same: boolean }>();

  /** For each file, whether it is its baseline again; false when it can't tell. */
  private async backToBefore(
    sessionId: string,
    cwd: string,
    root: string,
    ops: FileOps[],
    seen: (Stats | null)[],
    befores: Before[],
  ): Promise<boolean[]> {
    const back = ops.map(() => false);
    const asked: { i: number; key: string; stamp: string; s: Stats }[] = [];
    ops.forEach((f, i) => {
      const s = seen[i];
      const before = befores[i]!;
      if (!s || (before.kind !== 'row' && before.kind !== 'git')) return;
      if (!s.isFile() || s.size > FILE_TEXT_MAX) return;
      const key = `${sessionId}\0${this.keyOf(f.rel)}`;
      const tag = before.kind === 'row' ? before.tag : `git\0${before.oid}`;
      const stamp = `${s.size}\0${s.mtimeMs}\0${s.ctimeMs}\0${s.ino}\0${tag}`;
      const kept = this.sameKept.get(key);
      if (kept?.stamp === stamp) back[i] = kept.same;
      else asked.push({ i, key, stamp, s });
    });
    if (asked.length === 0) return back;
    // Recorded baselines: by size first, then the bytes (read from the database only now).
    const rows = asked.filter((a) => befores[a.i]!.kind === 'row');
    await mapLimited(rows, COMPARE_AT_ONCE, async ({ i, s }) => {
      const before = befores[i] as Extract<Before, { kind: 'row' }>;
      // The record may have lost its CRs: then the file is at most twice its size.
      const fits = before.record
        ? s.size >= before.size && s.size <= before.size * 2
        : s.size === before.size;
      if (!fits) return;
      const data = this.deps.store.baseline(sessionId, before.key)?.content;
      if (!data) return;
      const now = await readFile(path.join(root, ...ops[i]!.rel.split('/'))).catch(() => null);
      back[i] = now !== null && sameContent(now, data, before.record);
    });
    // The start commit's: every file cleaned and hashed by one git run.
    const fromGit = asked.filter((a) => befores[a.i]!.kind === 'git');
    const hashes = await this.gitHashes(
      cwd,
      fromGit.map((a) => ops[a.i]!.rel),
    );
    fromGit.forEach((a, j) => {
      const before = befores[a.i] as Extract<Before, { kind: 'git' }>;
      back[a.i] = hashes?.[j] === before.oid;
    });
    for (const { i, key, stamp, s } of asked) {
      if (Date.now() - Math.max(s.mtimeMs, s.ctimeMs) <= RACY_MS) continue;
      if (this.sameKept.size >= SAME_KEPT) this.sameKept.clear();
      this.sameKept.set(key, { stamp, same: back[i]! });
    }
    return back;
  }

  // ── since this chat started ──────────────────────────────────────────────

  private async gitText(args: string[], cwd: string, input?: string): Promise<string | null> {
    try {
      return (await this.git(args, cwd, input === undefined ? {} : { input })).toString('utf8');
    } catch {
      return null;
    }
  }

  /** Whether `cwd` is in a git work tree; one answer serves the calls of a few seconds. */
  private isRepo(cwd: string): Promise<boolean> {
    const now = Date.now();
    const known = this.repos.get(cwd);
    if (known && known.until > now) return known.answer;
    const answer = this.gitText(['rev-parse', '--is-inside-work-tree'], cwd).then(
      (out) => out?.trim() === 'true',
    );
    if (this.repos.size > 200) this.repos.clear();
    this.repos.set(cwd, { answer, until: now + REPO_TTL_MS });
    return answer;
  }

  /** The commit checked out now; the empty tree in a repo without commits. */
  private async head(cwd: string): Promise<string | null> {
    const head = (await this.gitText(['rev-parse', '--verify', '-q', 'HEAD'], cwd))?.trim();
    if (head) return head;
    return (await this.gitText(['hash-object', '-t', 'tree', '--stdin'], cwd, ''))?.trim() || null;
  }

  /** Whether `commit` is in the repo; null when git couldn't say (busy, timed out, missing). */
  private async exists(cwd: string, commit: string): Promise<boolean | null> {
    try {
      await this.git(['cat-file', '-e', `${commit}^{tree}`], cwd);
      return true;
    } catch (err) {
      return err instanceof GitError && err.reason === 'exit' ? false : null;
    }
  }

  /**
   * Records the commit the chat starts from, when none is recorded yet: on
   * its first turn here (`onUserMessage`), or the first `files.changes`.
   */
  noteStart(sessionId: string, cwd: string): Promise<void> {
    if (this.closed || this.deps.store.start(sessionId)) return Promise.resolve();
    let p = this.starting.get(sessionId);
    if (!p) {
      p = (async () => {
        if (this.deps.store.start(sessionId)) return;
        const at = this.deps.now();
        const commit = (await this.isRepo(cwd)) ? await this.head(cwd) : null;
        if (this.closed) return; // the database may be closing
        if (!this.deps.store.start(sessionId)) this.deps.store.setStart(sessionId, commit, at);
      })().finally(() => this.starting.delete(sessionId));
      this.tracked(p);
      this.starting.set(sessionId, p);
    }
    return p;
  }

  /** The recorded start, made now when missing (or when its commit is gone); null: not a repo. */
  private async startOf(
    sessionId: string,
    cwd: string,
  ): Promise<{ commit: string; at: number } | null> {
    if (!(await this.isRepo(cwd))) return null;
    await this.noteStart(sessionId, cwd);
    const known = this.deps.store.start(sessionId);
    // Kept unless git says it is gone: a busy or slow git must not move the start.
    if (known?.commit && (await this.exists(cwd, known.commit)) !== false) {
      return { commit: known.commit, at: known.at };
    }
    // Not a repo when the chat started, or the commit is gone (a rebase, a gc): from now.
    const commit = await this.head(cwd);
    if (!commit) return null;
    const at = this.deps.now();
    this.deps.store.setStart(sessionId, commit, at);
    return { commit, at };
  }

  /** The commit "edited" falls back to: the chat's start, else HEAD. */
  private async baseCommit(sessionId: string, cwd: string): Promise<string | null> {
    if (!(await this.isRepo(cwd))) return null;
    const known = this.deps.store.start(sessionId)?.commit;
    if (known && (await this.exists(cwd, known)) !== false) return known;
    return this.head(cwd);
  }

  /** A path git takes from a line of stdin as it is (no line break, not C-quoted). */
  private static plainLine(rel: string): boolean {
    return !/[\n\r]/.test(rel) && !rel.startsWith('"');
  }

  /**
   * The blob of each of `rels` (relative to `cwd`) in `commit`, null when it
   * isn't a file there; null when git can't tell.
   */
  private async gitBlobs(
    cwd: string,
    commit: string,
    rels: string[],
  ): Promise<Map<string, string | null> | null> {
    const asked = rels.filter((r) => !/[\n\r]/.test(r));
    if (asked.length === 0) return new Map();
    const out = await this.gitText(
      ['cat-file', '--batch-check'],
      cwd,
      asked.map((r) => `${commit}:./${r}\n`).join(''),
    );
    if (out === null) return null;
    const lines = out.split('\n');
    const blobs = new Map<string, string | null>();
    asked.forEach((r, i) => {
      const [oid, type] = (lines[i] ?? '').split(' ');
      if (lines[i] !== undefined) blobs.set(r, type === 'blob' && oid ? oid : null);
    });
    return blobs;
  }

  /**
   * The blob each of `rels` (relative to `cwd`) would be if added now (line
   * endings and filters applied), by one `git hash-object`; undefined for one
   * git can't be given, or when git fails.
   */
  private async gitHashes(cwd: string, rels: string[]): Promise<(string | undefined)[]> {
    const plain = rels.filter((r) => ChatFiles.plainLine(r));
    if (plain.length === 0) return rels.map(() => undefined);
    // git reads the paths from the top of the work tree.
    const prefix = (await this.gitText(['rev-parse', '--show-prefix'], cwd))?.replace(/\n$/, '');
    const out =
      prefix === undefined
        ? null
        : await this.gitText(
            ['hash-object', '--stdin-paths'],
            cwd,
            plain.map((r) => `${prefix}${r}\n`).join(''),
          );
    const lines = out?.split('\n') ?? [];
    const byRel = new Map(plain.map((r, i) => [r, lines[i]?.trim() || undefined]));
    return rels.map((r) => byRel.get(r));
  }

  private async sinceStart(sessionId: string, cwd: string): Promise<FileChanges['sinceStart']> {
    const start = await this.startOf(sessionId, cwd);
    if (!start) return null;
    const [diff, untracked] = await Promise.all([
      this.gitText(
        ['diff', '--name-status', '-z', '--no-renames', '--relative', start.commit, '--', '.'],
        cwd,
      ),
      this.gitText(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], cwd),
    ]);
    const found = new Map<string, ChangedFile['change']>();
    if (diff !== null) {
      const fields = zFields(Buffer.from(diff, 'utf8'));
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const status = fields[i]!;
        const p = fields[i + 1]!;
        found.set(
          p,
          status.startsWith('A') ? 'added' : status.startsWith('D') ? 'deleted' : 'modified',
        );
      }
    }
    if (untracked !== null) {
      // A nested repository shows as its folder (`x/`): not a file.
      for (const p of zFields(Buffer.from(untracked, 'utf8')))
        if (!p.endsWith('/')) found.set(p, 'added');
    }
    const root = await realpath(cwd).catch(() => cwd);
    const list = [...found].filter(([p]) => !this.isWorktreePath(p)).slice(0, SINCE_SCAN_MAX);
    const files = await mapLimited(
      list,
      STAT_AT_ONCE,
      async ([p, change]): Promise<ChangedFile> => {
        const s =
          change === 'deleted'
            ? null
            : await lstat(path.join(root, ...p.split('/'))).catch(() => null);
        return { path: p, change, at: s ? s.mtimeMs : start.at };
      },
    );
    files.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
    // The newest when there are more than a list holds.
    return { commit: start.commit, since: start.at, files: files.slice(0, this.listMax) };
  }

  async changes(sessionId: string, cwd: string): Promise<FileChanges> {
    await stat(cwd).catch((err: unknown) => {
      throw fsFailure(err, "This chat's folder");
    });
    // The start first: "edited" may fall back to it.
    const sinceStart = await this.sinceStart(sessionId, cwd);
    const edited = await this.editedFiles(sessionId, cwd);
    return { edited, sinceStart };
  }

  // ── baselines ────────────────────────────────────────────────────────────

  private static fromBytes(data: Buffer): FileBaseline {
    const d = decode(data);
    return d.kind === 'binary'
      ? { kind: 'binary' }
      : { kind: 'text', content: d.content, lossy: d.lossy };
  }

  private static fromRow(row: BaselineRow): FileBaseline {
    if (row.kind === 'absent') return { kind: 'absent' };
    if (row.kind === 'binary' || row.content === null) return { kind: 'binary' };
    return ChatFiles.fromBytes(row.content);
  }

  /** `rel` in `commit`, as checked out here (line endings, filters); absent when not in it. */
  private async gitBlob(cwd: string, commit: string, rel: string): Promise<FileBaseline> {
    if (/[\n\r]/.test(rel)) return { kind: 'unknown' };
    const check = await this.gitText(['cat-file', '--batch-check'], cwd, `${commit}:./${rel}\n`);
    if (check === null) return { kind: 'unknown' };
    const line = check.split('\n')[0] ?? '';
    if (line.endsWith(' missing')) return { kind: 'absent' };
    const [, type, size] = line.split(' ');
    if (type !== 'blob') return { kind: 'absent' };
    if (Number(size) > FILE_TEXT_MAX) {
      throw new ServiceError(FILES_ERRORS.tooLarge, `${rel} is too large to compare`);
    }
    try {
      // A filter (Git LFS) can hand back far more than the blob's size.
      return ChatFiles.fromBytes(
        await this.git(['cat-file', '--filters', `${commit}:./${rel}`], cwd, {
          maxBytes: FILE_TEXT_MAX,
        }),
      );
    } catch (err) {
      if (err instanceof GitError && err.reason === 'tooLarge') {
        throw new ServiceError(FILES_ERRORS.tooLarge, `${rel} is too large to compare`);
      }
      return { kind: 'unknown' };
    }
  }

  async baseline(
    sessionId: string,
    cwd: string,
    rel: string,
    source: BaselineSource,
  ): Promise<FileBaseline> {
    // Read from git and the database only, never the disk: a file deleted with its
    // folder has a baseline too. So the path is checked by its parts alone.
    const segments = relSegments(rel, this.platform);
    if (segments.length === 0) {
      throw new ServiceError(FILES_ERRORS.notAFile, "This chat's folder is not a file");
    }
    const tidy = segments.join('/');
    if (source === 'sinceStart') {
      if (!(await this.isRepo(cwd))) return { kind: 'unknown' };
      const start = await this.startOf(sessionId, cwd);
      return start ? this.gitBlob(cwd, start.commit, tidy) : { kind: 'unknown' };
    }
    const row = this.deps.store.baseline(sessionId, this.keyOf(tidy));
    if (row) return ChatFiles.fromRow(row);
    const ops = await this.fileOps(sessionId, cwd).catch(() => []);
    const first = ops.find((f) => this.keyOf(f.rel) === this.keyOf(tidy))?.first;
    if (first === 'add') return { kind: 'absent' };
    const commit = await this.baseCommit(sessionId, cwd);
    if (!commit) return { kind: 'unknown' };
    const fromGit = await this.gitBlob(cwd, commit, tidy);
    // Not in git: new when the chat wrote it whole; else it was there, untracked, and unknown.
    if (fromGit.kind === 'absent' && first !== 'write') return { kind: 'unknown' };
    return fromGit;
  }

  // ── snapshots from live turns ────────────────────────────────────────────

  /** Resolves once every snapshot started so far is stored (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private track(p: Promise<void>): void {
    this.pending.add(p);
    this.tracked(p);
    void p.finally(() => this.pending.delete(p));
  }

  /**
   * A message of a live turn of the chat in `cwd`. An edit call starting (its
   * `tool_use`) takes a snapshot of its file, when none is stored, before the
   * tool runs; the tool's result, when it reports the original content,
   * replaces that snapshot. Must not throw; failures are reported.
   */
  noteLive(sessionId: string, cwd: string, m: unknown): void {
    if (this.closed) return;
    try {
      if (!this.reals.has(cwd)) {
        this.reals.set(cwd, cwd);
        void realpath(cwd).then(
          (real) => this.reals.set(cwd, real),
          () => {},
        );
      }
      if (!isRec(m) || !isRec(m.message) || !Array.isArray(m.message.content)) return;
      if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (isRec(b) && b.type === 'tool_use') this.noteCall(sessionId, cwd, b);
        }
      } else if (m.type === 'user') {
        const ids = m.message.content
          .map((b) => (isRec(b) && b.type === 'tool_result' ? str(b.tool_use_id) : ''))
          .filter(Boolean);
        // An edit's result (it may have failed): "edited" is read again.
        if (ids.some((id) => this.seen.has(id))) this.bumpLive(sessionId);
        for (const id of ids) {
          const folder = this.making.get(id);
          if (folder === undefined) continue;
          this.making.delete(id);
          this.deps.onFileWritten?.(folder);
        }
        if (ids[0] && isRec(m.tool_use_result)) {
          this.noteRecord(sessionId, cwd, ids[0], m.tool_use_result);
        }
      }
    } catch (err) {
      this.deps.onError?.(err, `files: live edit of ${sessionId}`);
    }
  }

  private bumpLive(sessionId: string): void {
    this.liveEdits.set(sessionId, (this.liveEdits.get(sessionId) ?? 0) + 1);
  }

  private liveRoots(cwd: string): string[] {
    const real = this.reals.get(cwd);
    return real && real !== cwd ? [cwd, real] : [cwd];
  }

  private noteCall(sessionId: string, cwd: string, b: Rec): void {
    const name = str(b.name);
    const id = str(b.id);
    const input = isRec(b.input) ? b.input : {};
    const claude = CLAUDE_EDITS[name];
    const targets: { path: string; op: EditOp['op'] }[] = claude
      ? [{ path: str(input[claude.key]), op: claude.op }]
      : name === CODEX_PATCH
        ? codexChanges(input).map((c) => ({
            path: c.path,
            op: c.kind === 'add' ? 'add' : c.kind === 'delete' ? 'delete' : 'edit',
          }))
        : [];
    if (targets.length > 0) this.bumpLive(sessionId);
    const makes =
      claude?.op === 'write' ||
      (name === CODEX_PATCH && codexChanges(input).some((c) => c.kind === 'add' || c.movePath));
    if (makes && id) {
      if (this.making.size >= CLAIMS_KEPT) this.making.clear();
      this.making.set(id, cwd);
    }
    for (const t of targets) {
      const rel = t.path ? transcriptRel(t.path, this.liveRoots(cwd), this.platform) : null;
      if (rel === null || this.isWorktreePath(rel)) continue;
      const key = this.keyOf(rel);
      if (this.seen.size > 1000) this.seen.clear();
      this.seen.set(id, key);
      const claim = `${sessionId}\0${key}`;
      if (this.deps.store.baseline(sessionId, key) || this.firstLive.has(claim)) continue;
      if (this.firstLive.size >= CLAIMS_KEPT) this.firstLive.clear();
      this.firstLive.set(claim, id);
      this.track(this.snapshot(sessionId, cwd, rel, key, id, t.op, input));
    }
  }

  /**
   * Stores the file as it is now, when it is still the version the edit
   * starts from: an `Edit`'s `old_string` is in it, a `Write` doesn't match
   * the new content yet. Otherwise the tool ran first: nothing is stored.
   */
  private async snapshot(
    sessionId: string,
    cwd: string,
    rel: string,
    key: string,
    toolUseId: string,
    op: EditOp['op'],
    input: Rec,
  ): Promise<void> {
    try {
      if (!this.roomFor(sessionId, 0, true)) return;
      const base = { path: rel, source: 'snapshot' as const, toolUseId, at: this.deps.now() };
      const at = await resolveInProject(cwd, rel, { allowMissing: true }).catch((err: unknown) => {
        // Its folder isn't there either (a Write making one): the file is new.
        if (err instanceof ServiceError && err.code === FILES_ERRORS.notFound) return null;
        throw err;
      });
      if (!at || !at.exists) {
        this.deps.store.addFirst(sessionId, key, { ...base, kind: 'absent', content: null });
        return;
      }
      if (op === 'add') return; // "added", yet it is there: the patch already ran
      const s = await stat(at.abs);
      if (!s.isFile() || s.size > FILE_TEXT_MAX) return;
      const data = await readFile(at.abs);
      if (!this.roomFor(sessionId, data.length, true)) return;
      const d = decode(data);
      if (d.kind === 'text') {
        const text = d.content.replace(/\r\n/g, '\n');
        const edits = Array.isArray(input.edits) ? input.edits : [];
        const old = str(input.old_string) || (isRec(edits[0]) ? str(edits[0].old_string) : '');
        if (old && !text.includes(old.replace(/\r\n/g, '\n'))) return;
        if (op === 'write' && typeof input.content === 'string' && d.content === input.content)
          return;
      }
      this.deps.store.addFirst(sessionId, key, {
        ...base,
        kind: d.kind === 'binary' ? 'binary' : 'text',
        content: data,
      });
    } catch (err) {
      // Outside the folder, unreadable, gone: no snapshot.
      if (!(err instanceof ServiceError)) this.deps.onError?.(err, `files: snapshot of ${rel}`);
    }
  }

  /** A live edit's result reports the file's original content (Claude's `originalFile`). */
  private noteRecord(sessionId: string, cwd: string, toolUseId: string, r: Rec): void {
    const key = this.seen.get(toolUseId);
    if (key === undefined) return; // its call wasn't seen live: it may not be the first edit
    this.seen.delete(toolUseId);
    if (!('originalFile' in r)) return;
    const rel = transcriptRel(str(r.filePath), this.liveRoots(cwd), this.platform);
    if (rel === null || this.keyOf(rel) !== key) return;
    const original = r.originalFile;
    const base = { path: rel, source: 'record' as const, toolUseId, at: this.deps.now() };
    const row =
      typeof original === 'string'
        ? { ...base, kind: 'text' as const, content: Buffer.from(original, 'utf8') }
        : original === null && r.type === 'create'
          ? { ...base, kind: 'absent' as const, content: null }
          : null;
    if (!row) return;
    const known = this.deps.store.baseline(sessionId, key);
    if (!known) {
      // Only the file's first live edit: a later one's original is the first one's result.
      if (this.firstLive.get(`${sessionId}\0${key}`) !== toolUseId) return;
      if (this.roomFor(sessionId, row.content?.length ?? 0, true)) {
        this.deps.store.addFirst(sessionId, key, row);
      }
    } else if (
      known.toolUseId === toolUseId &&
      this.roomFor(sessionId, (row.content?.length ?? 0) - (known.content?.length ?? 0), false)
    ) {
      this.deps.store.replaceFor(sessionId, key, row);
    }
  }

  /** Whether `bytes` more (in a new baseline: `adding`) fit in the chat's; capped by count and size. */
  private roomFor(sessionId: string, bytes: number, adding: boolean): boolean {
    const store = this.deps.store;
    if (adding && store.count(sessionId) >= MAX_BASELINES) return false;
    return store.bytes(sessionId) + bytes <= (this.deps.maxBaselineBytes ?? MAX_BASELINE_BYTES);
  }

  /** The chat is gone from here (ended, archived, moved away): what is kept in memory goes. */
  forget(sessionId: string): void {
    this.edited.delete(sessionId);
    this.liveEdits.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const claim of [...this.firstLive.keys()]) {
      if (claim.startsWith(prefix)) this.firstLive.delete(claim);
    }
  }
}
