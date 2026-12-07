/**
 * `git.fetch`, `git.pull` and `git.push`: 2 minutes each, never a prompt
 * (no terminal, no askpass, SSH in `BatchMode`), so a missing login fails
 * at once as `AUTH`.
 *
 * - Fetch: every remote, pruning the branches gone from them.
 * - Pull: the user's strategy (`pull.rebase`, `pull.ff`,
 *   `branch.<name>.rebase`); with none set, `--ff-only`, and a diverged
 *   branch is `DIVERGED`. Stopped on conflicts: `CONFLICT`, the merge or
 *   rebase left for the panel.
 * - Push: the current branch only, to its upstream, by an explicit refspec
 *   with no `+` (`refs/heads/<b>:<branch.<b>.merge>` on `branch.<b>.remote`),
 *   so neither `push.default`, a remote's `push` refspecs (a forced one, say)
 *   nor `mirror` can push anything else or force it; `mirror` is turned off
 *   for the call. `publish` with no upstream pushes the branch to the default
 *   remote under its own name and sets it as its upstream. The remote ahead
 *   is `REJECTED`.
 */
import { GIT_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError } from '../files/git.js';
import { failure, gitWords, type Repo } from './repo.js';
import { defaultRemoteOf, readSequence, remotesOf } from './status.js';

const AUTH =
  /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(publickey|returned error: 401|HTTP Basic: Access denied|Invalid username or password/i;
const DIVERGED =
  /Not possible to fast-forward|Need to specify how to reconcile divergent branches|have diverged/i;
const REJECTED = /\[rejected\]/;

/** Fetch, pull or push failed: `AUTH` for a missing login, else as `more` says. */
const networkFailure = (
  err: unknown,
  more?: (words: string) => ServiceError | null,
): ServiceError => {
  if (err instanceof GitError && err.reason === 'exit') {
    const words = gitWords(err);
    if (AUTH.test(words)) return new ServiceError(GIT_ERRORS.auth, words);
    const other = more?.(words);
    if (other) return other;
  }
  return failure(err);
};

/** `git.fetch`. */
export const fetchAll = (repo: Repo): Promise<void> =>
  repo.write(async () => {
    try {
      await repo.git(['fetch', '--all', '--prune'], { kind: 'network', wantOutput: true });
    } catch (err) {
      throw networkFailure(err);
    }
  });

/** A config value, or '' when it isn't set. */
const config = async (repo: Repo, key: string): Promise<string> => {
  try {
    return (await repo.text(['config', '--get', key])).trim();
  } catch {
    return '';
  }
};

const currentBranch = async (repo: Repo): Promise<string | null> => {
  try {
    return (await repo.text(['symbolic-ref', '-q', '--short', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
};

/** The user said how pulls go: merge, rebase or fast-forward only. */
const strategySet = async (repo: Repo): Promise<boolean> => {
  if ((await config(repo, 'pull.rebase')) || (await config(repo, 'pull.ff'))) return true;
  const branch = await currentBranch(repo);
  return branch !== null && (await config(repo, `branch.${branch}.rebase`)) !== '';
};

/** `git.pull`. */
export const pull = (repo: Repo): Promise<void> =>
  repo.write(async () => {
    const configured = await strategySet(repo);
    const before = (await readSequence(repo)).state;
    try {
      await repo.git(['pull', ...(configured ? [] : ['--ff-only'])], {
        kind: 'network',
        wantOutput: true,
      });
    } catch (err) {
      const stopped = before === 'none' && (await readSequence(repo)).state !== 'none';
      throw networkFailure(err, (words) => {
        if (stopped) return new ServiceError(GIT_ERRORS.conflict, words);
        if (DIVERGED.test(words)) return new ServiceError(GIT_ERRORS.diverged, words);
        return null;
      });
    }
  });

/** `-c remote.<r>.mirror=false push`: a mirror remote never pushes (or deletes) every ref. */
const pushTo = (remote: string): string[] => ['-c', `remote.${remote}.mirror=false`, 'push'];

/** `git.push`; `publish`: on the default remote, set as the upstream, when there is none. */
export const push = (repo: Repo, p: { publish?: boolean }): Promise<void> =>
  repo.write(async () => {
    const branch = await currentBranch(repo);
    if (branch === null) {
      throw new ServiceError(GIT_ERRORS.failed, 'fatal: You are not currently on a branch.');
    }
    const remote = await config(repo, `branch.${branch}.remote`);
    const merge = await config(repo, `branch.${branch}.merge`);
    // A full refspec, never with a `+`: a branch name never reads as an option or a forced push.
    const local = `refs/heads/${branch}`;
    let args: string[];
    if (remote && merge.startsWith('refs/')) {
      args = [...pushTo(remote), remote, `${local}:${merge}`];
    } else if (p.publish) {
      const to = defaultRemoteOf(await remotesOf(repo));
      if (to === null) {
        throw new ServiceError(GIT_ERRORS.failed, 'There is no remote to publish to.');
      }
      args = [...pushTo(to), '--set-upstream', to, `${local}:${local}`];
    } else {
      throw new ServiceError(
        GIT_ERRORS.failed,
        `fatal: The current branch ${branch} has no upstream branch.`,
      );
    }
    try {
      await repo.git(args, { kind: 'network', wantOutput: true });
    } catch (err) {
      throw networkFailure(err, (words) =>
        REJECTED.test(words) ? new ServiceError(GIT_ERRORS.rejected, words) : null,
      );
    }
  });
