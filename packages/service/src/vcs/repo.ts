/**
 * Git in a chat (the `git` capability): the repository that holds a chat's
 * folder, and how git runs on it. Design:
 * docs/superpowers/specs/2026-12-07-git-panel-design.md; the binding rules
 * are in `packages/protocol/src/git.ts`.
 *
 * The repository is the work tree git names for the chat's folder
 * (`rev-parse --show-toplevel`, with `safe.directory=` reset so a repository
 * someone else owns is never taken on trust, as format on save does). git
 * runs by its full path through the guarded runner (`files/git.ts`), always
 * in the repository's top, with:
 * - `-c safe.directory=` and `-c core.askPass=` (no askpass program at all),
 *   `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, no `GIT_ASKPASS` or
 *   `SSH_ASKPASS`, `GIT_EDITOR=true` and `GIT_SEQUENCE_EDITOR=true`
 *   (nothing ever waits for a person);
 * - `GIT_LITERAL_PATHSPECS=1` for every command that is given paths, and every
 *   path after `--` or on stdin. Commands that run hooks (commit, switch,
 *   pull, push, stash, continue) take no paths and leave it unset, so a
 *   hook's own git commands keep their globs;
 * - SSH in `BatchMode` for fetch, pull and push (`GIT_SSH_COMMAND`): the
 *   user's own SSH command (`GIT_SSH_COMMAND`, `core.sshCommand`) gets
 *   `-o BatchMode=yes` added; a `GIT_SSH` program is left as it is. git runs
 *   in its own process group, with no terminal to ask on either.
 *
 * Writes to one repository (its common git folder, so a worktree's too) run
 * one at a time, in order, and a read waits for a running write (`GitLanes`).
 */
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { FILES_ERRORS, GIT_ERRORS, GIT_OUTPUT_MAX, GitPathSchema } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import {
  createGitRunner,
  GIT_NETWORK_TIMEOUT_MS,
  GIT_WRITE_TIMEOUT_MS,
  GitError,
  GitLanes,
  type GitRunner,
} from '../files/git.js';
import { fsFailure, isInside } from '../files/project-path.js';

/** What kind of git call: how long it may take and what it may do. */
export type CallKind =
  /** Reads (the default): the usual limit, paths literal. */
  | 'read'
  /** A local write given paths (add, restore, apply). */
  | 'paths'
  /** A local write that may run hooks (switch, stash, commit's friends). */
  | 'hooks'
  /** A commit, continue or abort: hooks that may lint and test, 2 minutes. */
  | 'commit'
  /** Fetch, pull, push: 2 minutes, SSH in BatchMode. */
  | 'network';

export type CallOptions = {
  kind?: CallKind;
  input?: string | Buffer;
  /** Keep the ends of both outputs, for a failure's message (a hook's output). */
  wantOutput?: boolean;
};

/** The SSH command fetch, pull and push use when the user chose none. */
export const BATCH_SSH = 'ssh -o BatchMode=yes';

const notARepo = (why?: string): ServiceError =>
  new ServiceError(GIT_ERRORS.notARepo, why ?? "This chat's folder is not in a git repository.");

/** The last `GIT_OUTPUT_MAX` characters of `text`. */
export const tail = (text: string): string =>
  text.length > GIT_OUTPUT_MAX ? text.slice(-GIT_OUTPUT_MAX) : text;

/** git's own words for a failure: stderr, else stdout, trimmed (their ends). */
export const gitWords = (err: GitError): string => {
  const out = [err.stderr.trim(), err.stdout.trim()].filter((s) => s !== '').join('\n');
  return tail(out || err.message);
};

const LOCKED =
  /index\.lock'?: File exists|Another git process seems to be running|Unable to create '[^']*\.lock'/i;
const NOT_A_REPO = /not a git repository|must be run in a work tree|dubious ownership/i;

/**
 * The `ServiceError` for a git failure: `LOCKED`, `NOT_A_REPO`, or
 * `GIT_FAILED` with git's own words. Anything but a `GitError` is passed on.
 */
export const failure = (err: unknown): ServiceError => {
  if (err instanceof ServiceError) return err;
  if (!(err instanceof GitError)) throw err;
  switch (err.reason) {
    case 'timeout':
      return new ServiceError(GIT_ERRORS.failed, 'git took too long and was stopped.');
    case 'busy':
      return new ServiceError(GIT_ERRORS.failed, 'git is busy. Try again in a moment.');
    case 'tooLarge':
      return new ServiceError(GIT_ERRORS.failed, "git's answer was too large.");
    case 'spawn':
      return new ServiceError(GIT_ERRORS.failed, err.message);
    case 'exit': {
      const words = gitWords(err);
      if (LOCKED.test(words)) return new ServiceError(GIT_ERRORS.locked, words);
      if (NOT_A_REPO.test(words)) return notARepo(words);
      return new ServiceError(GIT_ERRORS.failed, words);
    }
  }
};

/** Whether `p` is inside the chat's folder `prefix` (`''`: the whole repository); the folder itself isn't. */
export const insideChat = (prefix: string, p: string): boolean =>
  prefix === '' ? true : p.startsWith(`${prefix}/`);

/** A path from git that the protocol can carry (a `GitPathSchema` path). */
export const validPath = (p: string): boolean => GitPathSchema.safeParse(p).success;

/** NUL-terminated paths, for `--pathspec-from-file=- --pathspec-file-nul`. */
export const nulList = (paths: readonly string[]): string => paths.map((p) => `${p}\0`).join('');

export type VcsOptions = {
  /** Tests: how git runs (default: its own runner, 4 at once). */
  run?: GitRunner;
  lanes?: GitLanes;
  /** Tests: the limits for local writes, and for commits and the network. */
  limits?: { writeMs?: number; longMs?: number };
};

/** One chat's repository, and git on it. */
export class Repo {
  constructor(
    /** The repository's top (real path). */
    readonly top: string,
    /** The chat's folder relative to `top`, `/`-separated; `''` at the top. */
    readonly prefix: string,
    /** The chat's folder as the chat names it (for the bin). */
    readonly chatDir: string,
    /** This work tree's git folder (HEAD, index, MERGE_HEAD…). */
    readonly gitDir: string,
    /** The repository's shared git folder (refs, packed-refs); `gitDir` but in a linked worktree. */
    readonly commonDir: string,
    private readonly vcs: Vcs,
  ) {}

  /** Where this repository's writes queue (shared by its worktrees). */
  get key(): string {
    return this.commonDir;
  }

  /** Runs `fn` as a write: after every write asked before it, none beside it. */
  write<T>(fn: () => Promise<T>): Promise<T> {
    return this.vcs.lanes.write(this.key, fn);
  }

  /** Runs `fn` as a read: once the writes asked before it are done. */
  read<T>(fn: () => Promise<T>): Promise<T> {
    return this.vcs.lanes.read(this.key, fn);
  }

  /** Runs git in the repository's top; rejects `GitError`. */
  async git(args: string[], o: CallOptions = {}): Promise<Buffer> {
    const kind = o.kind ?? 'read';
    const env: Record<string, string | undefined> = {
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ASKPASS: undefined,
      SSH_ASKPASS: undefined,
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      GIT_LITERAL_PATHSPECS: kind === 'read' || kind === 'paths' ? '1' : undefined,
    };
    if (kind === 'network') {
      const ssh = await this.sshCommand();
      if (ssh !== undefined) env.GIT_SSH_COMMAND = ssh;
    }
    const timeoutMs =
      kind === 'network' || kind === 'commit'
        ? this.vcs.longMs
        : kind === 'read'
          ? undefined
          : this.vcs.writeMs;
    return this.vcs.run(args, this.top, {
      env,
      ...(timeoutMs === undefined ? {} : { timeoutMs, waitMs: timeoutMs }),
      ...(o.input === undefined ? {} : { input: o.input }),
      ...(o.wantOutput ? { stderrMax: GIT_OUTPUT_MAX } : {}),
    });
  }

  /** `git` as text. */
  async text(args: string[], o: CallOptions = {}): Promise<string> {
    return (await this.git(args, o)).toString('utf8');
  }

  /** Whether `args` succeeds (a `--verify`, say); false when git says no. */
  async ok(args: string[]): Promise<boolean> {
    try {
      await this.git(args);
      return true;
    } catch (err) {
      if (err instanceof GitError && err.reason === 'exit') return false;
      throw err;
    }
  }

  /** A sha for `rev` (`rev-parse -q --verify`), or null. */
  async revParse(rev: string): Promise<string | null> {
    try {
      const out = (
        await this.text(['rev-parse', '-q', '--verify', '--end-of-options', rev])
      ).trim();
      return out || null;
    } catch (err) {
      if (err instanceof GitError && err.reason === 'exit') return null;
      throw err;
    }
  }

  /**
   * The SSH command for the network, in `BatchMode`: `ssh -o BatchMode=yes`,
   * or the user's own (`GIT_SSH_COMMAND`, `core.sshCommand`) with the option
   * added. A `GIT_SSH` program takes no options: it is left as it is
   * (undefined).
   */
  private async sshCommand(): Promise<string | undefined> {
    const chosen =
      process.env.GIT_SSH_COMMAND ||
      (await this.text(['config', '--get', 'core.sshCommand']).catch(() => '')).trim();
    if (chosen) return /BatchMode/i.test(chosen) ? chosen : `${chosen} -o BatchMode=yes`;
    if (process.env.GIT_SSH) return undefined;
    return BATCH_SSH;
  }
}

/** git for the Git panel: its own runner (so a slow push never holds up `files.*`) and lanes. */
export class Vcs {
  readonly run: GitRunner;
  readonly lanes: GitLanes;
  /** A local write's limit. */
  readonly writeMs: number;
  /** A commit's (hooks), continue's, abort's, and the network's. */
  readonly longMs: number;

  constructor(o: VcsOptions = {}) {
    this.writeMs = o.limits?.writeMs ?? GIT_WRITE_TIMEOUT_MS;
    this.longMs = o.limits?.longMs ?? GIT_NETWORK_TIMEOUT_MS;
    this.run =
      o.run ??
      createGitRunner({
        baseArgs: ['-c', 'core.quotepath=off', '-c', 'safe.directory=', '-c', 'core.askPass='],
      });
    this.lanes = o.lanes ?? new GitLanes();
  }

  /**
   * The repository holding the chat's folder `cwd`. `NOT_A_REPO` when there
   * is none, or git won't trust it; `NOT_FOUND` when the folder is gone.
   */
  async open(cwd: string): Promise<Repo> {
    let dir: string;
    try {
      dir = await realpath(cwd);
    } catch (err) {
      throw fsFailure(err, "This chat's folder");
    }
    let lines: string[];
    try {
      const out = await this.run(
        ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
        dir,
      );
      lines = out.toString('utf8').split(/\r?\n/);
    } catch (err) {
      if (err instanceof GitError && err.reason === 'exit') {
        // git's own words when it won't trust the folder's owner.
        const words = gitWords(err);
        throw notARepo(/dubious ownership/i.test(words) ? words : undefined);
      }
      throw failure(err);
    }
    const [topOut, gitDirOut, commonOut] = lines;
    if (!topOut || !gitDirOut || !commonOut) throw notARepo();
    const resolved = async (p: string): Promise<string> => {
      const abs = path.resolve(dir, p);
      return realpath(abs).catch(() => abs);
    };
    const top = await resolved(topOut);
    if (!isInside(top, dir)) throw notARepo();
    const rel = path.relative(top, dir);
    const prefix = rel
      .split(path.sep)
      .filter((s) => s !== '')
      .join('/');
    if (prefix === '..' || prefix.startsWith('../')) throw notARepo();
    return new Repo(top, prefix, cwd, await resolved(gitDirOut), await resolved(commonOut), this);
  }
}

/** `OUTSIDE_PROJECT` for a path outside the chat's folder (the folder itself included). */
export const refuseOutside = (repo: Repo, paths: readonly string[]): void => {
  for (const p of paths) {
    if (!insideChat(repo.prefix, p)) {
      throw new ServiceError(FILES_ERRORS.outsideProject, `${p} is outside this chat's folder`);
    }
  }
};
