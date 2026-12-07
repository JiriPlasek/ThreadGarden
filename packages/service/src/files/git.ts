/**
 * The git that files in a chat run: read-only commands with a time limit, an
 * output limit and at most a few at once, so a huge repository or a slow
 * disk never holds up the service. The time limit counts from the call, the
 * wait for a free slot included, and only so many calls wait: past that a
 * call fails at once rather than queue.
 *
 * git is the one found on PATH (`gitPath`), by its full path: a bare `git`
 * run in a project folder on Windows would run a `git.exe` from that folder.
 *
 * The Git panel (`vcs/`) also writes through here: `GitLanes` runs one
 * repository's writes one at a time, in order, and makes reads wait for a
 * running write; a call may set its own environment (no prompts) and longer
 * limits (`GIT_WRITE_TIMEOUT_MS`, `GIT_NETWORK_TIMEOUT_MS`).
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cleanEnv } from '../power/push-check.js';
import { findOnPath } from '../which.js';

/**
 * Kills a process and everything it started: its process group on POSIX
 * (spawned `detached`), `taskkill /T` on Windows, where git.exe is a launcher
 * whose children (`git-remote-https`, `ssh`, hooks) would outlive it.
 */
export const killTree = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    const pid = child.pid;
    if (pid === undefined) return resolve();
    if (process.platform === 'win32') {
      // The callback fires once taskkill is done, so files git held are released by then.
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () =>
        resolve(),
      );
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    resolve();
  });

/** Most git processes the files methods run at once, service-wide. */
const GIT_AT_ONCE = 4;
/** Most calls waiting for a slot; more fail at once (`busy`). */
const GIT_MAX_WAITING = 32;
const GIT_TIMEOUT_MS = 15_000;
/** A local write's limit (a checkout's hooks, a stash of many files). */
export const GIT_WRITE_TIMEOUT_MS = 60_000;
/** Fetch, pull and push, and a commit (its hooks may lint and test). */
export const GIT_NETWORK_TIMEOUT_MS = 120_000;
/** How much of stderr a failure keeps by default (the start). */
const STDERR_KEEP = 4096;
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
    /** What git wrote to stdout before it failed (with `stderrMax`: its end, as long). */
    readonly stdout = '',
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
    /** Variables to set for this call; `undefined` removes one. */
    env?: Record<string, string | undefined>;
    /**
     * Keep the end of stderr, this many characters (a hook's output), and as
     * much of stdout for a failure; default the first 4 KB of stderr.
     */
    stderrMax?: number;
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
  opts: {
    input?: string | Buffer;
    maxBytes?: number;
    env?: Record<string, string | undefined>;
    stderrMax?: number;
  },
  timeoutMs: number,
): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const tail = opts.stderrMax;
    // Its own process group on POSIX (no terminal either): a time-out kills the
    // whole tree, hooks and `ssh` included.
    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    let settled = false;
    const max = opts.maxBytes ?? GIT_MAX_BYTES;
    /**
     * Stops it now: the tree killed, its pipes let go, the call failed at once
     * (a grandchild holding a pipe never keeps it waiting).
     */
    const stop = (e: GitError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      reject(e);
    };
    const timer = setTimeout(
      () => stop(new GitError('git timed out', null, err, 'timeout')),
      timeoutMs,
    );
    timer.unref();
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > max) {
        stop(new GitError('git output too large', null, err, 'tooLarge'));
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (tail === undefined) {
        if (err.length < STDERR_KEEP) err += d.toString('utf8');
      } else {
        err += d.toString('utf8');
        if (err.length > 2 * tail) err = err.slice(-tail);
      }
    });
    /** What a failure carries: with `stderrMax`, the ends of both outputs. */
    const failure = (message: string, code: number | null, reason: GitFailure): GitError => {
      if (tail === undefined) return new GitError(message, code, err, reason);
      const stdout = Buffer.concat(out).toString('utf8');
      return new GitError(message, code, err.slice(-tail), reason, stdout.slice(-tail));
    };
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GitError(`git could not start: ${e.message}`, null, err, 'spawn'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) return resolve(Buffer.concat(out));
      reject(failure(`git exited ${code}`, code, code === null ? 'spawn' : 'exit'));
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

/**
 * Writes run one at a time per key (a repository), in the order asked; a
 * read waits for the writes asked before it, then runs beside other reads.
 * A failed write doesn't stop the ones after it.
 */
export class GitLanes {
  /** Settles when the last write asked so far has; gone once it has. */
  private readonly tails = new Map<string, Promise<unknown>>();

  write<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key) ?? Promise.resolve();
    const mine = before.then(run, run);
    const settled = mine.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, settled);
    void settled.then(() => {
      if (this.tails.get(key) === settled) this.tails.delete(key);
    });
    return mine;
  }

  async read<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key);
    if (before) await before;
    return run();
  }
}

/** The `-z` output of git: NUL-separated fields, the empty last one dropped. */
export const zFields = (out: Buffer): string[] => {
  const parts = out.toString('utf8').split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
};
