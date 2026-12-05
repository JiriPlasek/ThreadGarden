/**
 * `files.blame` (blame in the editor): who last changed each line of a file
 * as it is on disk, from `git blame --porcelain`. Design:
 * docs/superpowers/specs/2026-12-05-git-blame-design.md.
 *
 * The file is resolved inside the chat's folder (`resolveInProject`); git
 * runs by its full path (`gitWith`, with `cleanEnv`) in the file's folder, so
 * a repo nested in the chat's folder counts too. Every call empties
 * `safe.directory` (as format on save does: git refuses a repo someone else
 * owns, even with `safe.directory=*` set) and reads paths literally (a file
 * named `*.ts` is that file, not a pattern).
 *
 * No blame (`noBlame`, never an error): outside a repo, a file git doesn't
 * track (or a repo with no commit yet), a binary file (a NUL in its first
 * 8 KB) or one past `FILE_BLAME_MAX`. git that fails or takes longer than
 * `BLAME_TIMEOUT_MS` is `BLAME_FAILED` with git's reason.
 *
 * Answers are kept by file (its size and mtime) and HEAD: the same file at
 * the same commit is answered again without running blame. Each line's
 * commit is a key of `commits`, which holds each commit's details once, its
 * full message included (one `git show` for up to `SHOW_BATCH` commits).
 */
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  FILES_ERRORS,
  FILE_BLAME_MAX,
  type BlameCommit,
  type FileBlame,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { gitWith, type Git } from '../power/push-check.js';
import { fsFailure, resolveInProject } from './project-path.js';

/** The longest one git call may take. */
export const BLAME_TIMEOUT_MS = 5000;
/** How many files' answers are kept. */
const CACHE_MAX = 64;
/** How much of a file is looked at for a NUL (git's own test for binary). */
const SNIFF_BYTES = 8000;
/** Commits per `git show` (well inside Windows' command line limit). */
const SHOW_BATCH = 100;
/** The longest message kept per commit. */
const MESSAGE_MAX = 4000;

/** Before every call: no repos taken on trust, paths read literally. */
const BASE = ['-c', 'safe.directory=', '--literal-pathspecs'];

export type BlameOptions = {
  /** Tests: how git runs (default: by full path, `BLAME_TIMEOUT_MS` per call). */
  git?: Git;
  /** Tests: the largest file blamed (default `FILE_BLAME_MAX`). */
  maxBytes?: number;
};

const none = (noBlame: NonNullable<FileBlame['noBlame']>): FileBlame => ({
  lines: [],
  commits: {},
  noBlame,
});

const failed = (err: unknown): ServiceError =>
  new ServiceError(FILES_ERRORS.blameFailed, err instanceof Error ? err.message : String(err));

/** Whether the file's first bytes hold a NUL. */
const looksBinary = async (abs: string): Promise<boolean> => {
  const fh = await open(abs, 'r');
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
};

/** A commit id git uses for lines not committed yet (all zeros, SHA-1 or SHA-256). */
const UNCOMMITTED = /^0+$/;
const HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ \d+(?: \d+)?$/;

/** `git blame --porcelain`: each line's commit, and what porcelain says of each commit. */
export const parsePorcelain = (
  out: string,
): { lines: FileBlame['lines']; commits: Record<string, Omit<BlameCommit, 'message'>> } => {
  const lines: FileBlame['lines'] = [];
  const commits: Record<string, Omit<BlameCommit, 'message'>> = {};
  let current: string | null = null;
  for (const row of out.split('\n')) {
    if (row.startsWith('\t')) {
      // The line itself: it belongs to the header above it.
      if (current !== null) lines.push({ commit: UNCOMMITTED.test(current) ? null : current });
      continue;
    }
    if (HEADER.test(row)) {
      current = row.slice(0, row.indexOf(' '));
      if (!UNCOMMITTED.test(current) && !commits[current]) {
        commits[current] = { author: '', authorMail: '', time: 0, summary: '' };
      }
      continue;
    }
    const c = current !== null ? commits[current] : undefined;
    if (!c) continue;
    const space = row.indexOf(' ');
    const key = space < 0 ? row : row.slice(0, space);
    const value = space < 0 ? '' : row.slice(space + 1);
    if (key === 'author') c.author = value;
    else if (key === 'author-mail') c.authorMail = value.replace(/^<|>$/g, '');
    else if (key === 'author-time') c.time = Number(value) * 1000;
    else if (key === 'summary') c.summary = value;
  }
  return { lines, commits };
};

/** `git show -s --format=%H%x00%B%x00`: each commit's whole message. */
const parseMessages = (out: string): Map<string, string> => {
  const found = new Map<string, string>();
  const parts = out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const hash = parts[i]!.trim();
    if (hash) found.set(hash, parts[i + 1]!.trimEnd().slice(0, MESSAGE_MAX));
  }
  return found;
};

/** Blames files, keeping the answers until the file or HEAD changes. */
export class Blamer {
  private readonly git: Git;
  private readonly maxBytes: number;
  /** By the file's real path: what it was blamed at, and the answer (or the run going). */
  private readonly cache = new Map<string, { key: string; answer: Promise<FileBlame> }>();

  constructor(o: BlameOptions = {}) {
    this.git = o.git ?? gitWith(undefined, BLAME_TIMEOUT_MS);
    this.maxBytes = o.maxBytes ?? FILE_BLAME_MAX;
  }

  /** Who last changed each line of `rel` in the chat folder `cwd`. */
  blame = async (cwd: string, rel: string): Promise<FileBlame> => {
    const p = await resolveInProject(cwd, rel);
    const s = await stat(p.abs).catch((err: unknown) => {
      throw fsFailure(err, p.rel);
    });
    if (!s.isFile()) throw new ServiceError(FILES_ERRORS.notAFile, `${p.rel} isn't a file`);
    if (s.size > this.maxBytes) return none('too-large');
    if (await looksBinary(p.abs).catch(() => false)) return none('binary');

    const dir = path.dirname(p.abs);
    const name = path.basename(p.abs);
    const run = (args: string[]): Promise<string> => this.git([...BASE, ...args], dir);

    let head: string;
    try {
      head = (await run(['rev-parse', '-q', '--verify', 'HEAD'])).trim();
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      if (reason === 'not a git repository') return none('not-repo');
      // No HEAD yet (a repo without a commit): nothing is committed.
      if (reason === 'git failed') return none('untracked');
      throw failed(err);
    }

    const key = `${s.size}:${s.mtimeMs}:${head}`;
    const kept = this.cache.get(p.abs);
    if (kept && kept.key === key) {
      // Most recently used last.
      this.cache.delete(p.abs);
      this.cache.set(p.abs, kept);
      return kept.answer;
    }

    const tracked = await run(['ls-files', '-z', '--', name]).catch((err: unknown) => {
      throw failed(err);
    });
    if (!tracked) return none('untracked');

    const answer = this.run(run, name);
    this.cache.delete(p.abs);
    this.cache.set(p.abs, { key, answer });
    while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    // A failure isn't kept: the next ask tries again.
    answer.catch(() => {
      if (this.cache.get(p.abs)?.answer === answer) this.cache.delete(p.abs);
    });
    return answer;
  };

  private run = async (run: (args: string[]) => Promise<string>, name: string) => {
    let out: string;
    try {
      out = await run(['-c', 'blame.ignoreRevsFile=', 'blame', '--porcelain', '--', name]);
    } catch (err) {
      throw failed(err);
    }
    const { lines, commits: found } = parsePorcelain(out);
    const ids = Object.keys(found);
    const messages = new Map<string, string>();
    for (let i = 0; i < ids.length; i += SHOW_BATCH) {
      const batch = ids.slice(i, i + SHOW_BATCH);
      try {
        const shown = await run(['show', '-s', '--no-color', '--format=%H%x00%B%x00', ...batch]);
        for (const [id, m] of parseMessages(shown)) messages.set(id, m);
      } catch (err) {
        throw failed(err);
      }
    }
    const commits: Record<string, BlameCommit> = {};
    for (const id of ids) {
      const c = found[id]!;
      commits[id] = { ...c, message: messages.get(id) ?? c.summary };
    }
    return { lines, commits } satisfies FileBlame;
  };
}
