/**
 * The git that files in a chat run: read-only commands with a time limit, an
 * output limit and at most a few at once, so a huge repository or a slow
 * disk never holds up the service. The time limit counts from the call, the
 * wait for a free slot included, and only so many calls wait: past that a
 * call fails at once rather than queue.
 *
 * git is the one found on PATH (`gitPath`), by its full path: a bare `git`
 * run in a project folder on Windows would run a `git.exe` from that folder.
 */
import { spawn } from 'node:child_process';
import { cleanEnv } from '../power/push-check.js';
import { findOnPath } from '../which.js';

/** Most git processes the files methods run at once, service-wide. */
const GIT_AT_ONCE = 4;
/** Most calls waiting for a slot; more fail at once (`busy`). */
const GIT_MAX_WAITING = 32;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BYTES = 64 * 1024 * 1024;
/** How long "git is not on PATH" is believed before PATH is looked at again. */
const NOT_FOUND_TTL_MS = 60_000;

/**
 * Why a run failed: `exit` (git said no: a non-zero exit code), `timeout`,
 * `tooLarge` (output past the limit), `spawn` (git missing or not started),
 * `busy` (no slot in time).
 */
export type GitFailure = 'exit' | 'timeout' | 'tooLarge' | 'spawn' | 'busy';

export class GitError extends Error {
  constructor(
    message: string,
    /** The exit code; null when it was killed or never started. */
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly reason: GitFailure = exitCode === null ? 'spawn' : 'exit',
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** Runs git with `args` in `cwd`, `input` on stdin; resolves stdout, rejects `GitError`. */
export type GitRunner = (
  args: string[],
  cwd: string,
  opts?: {
    input?: string | Buffer;
    /** From the call: waiting for a slot counts. */
    timeoutMs?: number;
    maxBytes?: number;
    /** Longest wait for a slot (at most `timeoutMs`); then `busy`. */
    waitMs?: number;
  },
) => Promise<Buffer>;

let found: { path: string | undefined; at: number } | undefined;

/** git's full path on PATH; looked up once (a miss again after a minute). */
export const gitPath = (): string | undefined => {
  const now = Date.now();
  if (found && (found.path !== undefined || now - found.at < NOT_FOUND_TTL_MS)) return found.path;
  // `.exe` only on Windows: a `git.cmd` can't be spawned without a shell.
  found = { path: findOnPath('git', { exts: ['.exe'] }), at: now };
  return found.path;
};

export type GitRunnerOptions = {
  atOnce?: number;
  maxWaiting?: number;
  /** The program to run (tests: node); undefined: not found. */
  command?: () => string | undefined;
  /** Put before every call's `args`. */
  baseArgs?: string[];
};

const runOnce = (
  file: string,
  args: string[],
  cwd: string,
  opts: { input?: string | Buffer; maxBytes?: number },
  timeoutMs: number,
): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const env = { ...cleanEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    let failed: GitError | undefined;
    const max = opts.maxBytes ?? GIT_MAX_BYTES;
    const timer = setTimeout(() => {
      failed = new GitError('git timed out', null, err, 'timeout');
      child.kill();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > max) {
        failed ??= new GitError('git output too large', null, err, 'tooLarge');
        child.kill();
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4096) err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new GitError(`git could not start: ${e.message}`, null, err, 'spawn'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed) return reject(failed);
      if (code === 0) return resolve(Buffer.concat(out));
      reject(new GitError(`git exited ${code}`, code, err, code === null ? 'spawn' : 'exit'));
    });
    // A git that exits before reading stdin (not a repository) must not fail the write.
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });

export const createGitRunner = (o: GitRunnerOptions = {}): GitRunner => {
  const atOnce = o.atOnce ?? GIT_AT_ONCE;
  const maxWaiting = o.maxWaiting ?? GIT_MAX_WAITING;
  const command = o.command ?? gitPath;
  const baseArgs = o.baseArgs ?? ['-c', 'core.quotepath=off'];
  let running = 0;
  const waiting: { go(): void }[] = [];

  const release = (): void => {
    running--;
    waiting.shift()?.go();
  };
  /** A slot within `ms`: true once it is this call's, false when none came. */
  const slot = (ms: number): Promise<boolean> => {
    if (running < atOnce) {
      running++;
      return Promise.resolve(true);
    }
    if (waiting.length >= maxWaiting || ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const w = {
        go: () => {
          clearTimeout(timer);
          running++;
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        const i = waiting.indexOf(w);
        if (i !== -1) waiting.splice(i, 1);
        resolve(false);
      }, ms);
      waiting.push(w);
    });
  };

  return async (args, cwd, opts = {}) => {
    const started = Date.now();
    const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
    const file = command();
    if (!file) throw new GitError('git was not found on PATH', null, '', 'spawn');
    if (!(await slot(Math.min(opts.waitMs ?? timeoutMs, timeoutMs)))) {
      throw new GitError('git is busy', null, '', 'busy');
    }
    try {
      const left = timeoutMs - (Date.now() - started);
      if (left <= 0) throw new GitError('git timed out', null, '', 'timeout');
      return await runOnce(file, [...baseArgs, ...args], cwd, opts, left);
    } finally {
      release();
    }
  };
};

/** The runner every files method shares. */
export const runGit: GitRunner = createGitRunner();

/** The `-z` output of git: NUL-separated fields, the empty last one dropped. */
export const zFields = (out: Buffer): string[] => {
  const parts = out.toString('utf8').split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
};
