/**
 * Router handlers for Git in a chat (the `git` capability): every `git.*`
 * method on the repository that holds the chat's folder (`vcs/`). A chat
 * with no folder here is `NO_PROJECT`; a folder in no repository
 * `NOT_A_REPO`. Each call keeps the repository watched for a while
 * (`git.changed` when HEAD, the index or the refs change), and every write
 * sends `git.changed` once it is done, whether it worked or not.
 */
import { FILES_ERRORS, type EventMsg } from '@threadgarden/protocol';
import type { Tools } from '../../projects/github.js';
import { pullRequests } from '../../vcs/pull-requests.js';
import type { TrashEnv } from '../../files/trash.js';
import { applyHunk, discard, stage, unstage } from '../../vcs/stage.js';
import { checkout, createBranch, deleteBranch, listBranches } from '../../vcs/branches.js';
import { commit } from '../../vcs/commit.js';
import { readDiff } from '../../vcs/diff.js';
import { readLog, showCommit } from '../../vcs/log.js';
import { fetchAll, pull, push } from '../../vcs/remote.js';
import { Vcs, type Repo } from '../../vcs/repo.js';
import { abortSequence, continueSequence } from '../../vcs/sequence.js';
import { applyStash, dropStash, listStashes, stash } from '../../vcs/stash.js';
import { readStatus } from '../../vcs/status.js';
import { RepoWatches } from '../../vcs/watch.js';
import { ServiceError, type Router } from '../router.js';

export type VcsDeps = {
  /** The chat's working folder; null or undefined: none here. */
  cwdOf(sessionId: string): Promise<string | null | undefined>;
  /** Sends an event to the app (every client: `git.changed` names its chat). */
  emit(e: EventMsg): void;
  /** A worker in WSL: a Windows drive's discarded file goes to the Recycle Bin. */
  host?: 'wsl';
  /** Tests: the bin's environment for `git.discard`. */
  trash?: Partial<TrashEnv>;
  /** Tests: git and its lanes. */
  vcs?: Vcs;
  /** GitHub CLI on the chat's machine. */
  tools?: Pick<Tools, 'run'>;
  /** Tests: how long gathered file events wait. */
  settleMs?: number;
  onError?: (err: unknown) => void;
};

export const registerVcsHandlers = (router: Router, deps: VcsDeps): { close(): void } => {
  const vcs = deps.vcs ?? new Vcs();
  const watches = new RepoWatches({
    emit: (sessionId) => deps.emit({ event: 'git.changed', data: { sessionId } }),
    ...(deps.settleMs === undefined ? {} : { settleMs: deps.settleMs }),
    ...(deps.onError ? { onError: deps.onError } : {}),
  });

  const repoOf = async (sessionId: string): Promise<Repo> => {
    const cwd = await deps.cwdOf(sessionId);
    if (!cwd) throw new ServiceError(FILES_ERRORS.noProject, 'This chat has no folder here');
    const repo = await vcs.open(cwd);
    watches.note(sessionId, repo);
    return repo;
  };

  /** A read. */
  const read = <T>(sessionId: string, run: (repo: Repo) => Promise<T>): Promise<T> =>
    repoOf(sessionId).then(run);

  /** A write: `git.changed` after it, whatever came of it. */
  const write = async <T>(sessionId: string, run: (repo: Repo) => Promise<T>): Promise<T> => {
    const repo = await repoOf(sessionId);
    try {
      return await run(repo);
    } finally {
      watches.changed(sessionId, repo);
    }
  };
  const done = {};

  router.register('github.pullRequests', (p) =>
    read(p.sessionId, (repo) => pullRequests(repo, deps.tools)),
  );
  router.register('git.status', (p) => read(p.sessionId, readStatus));
  router.register('git.stage', (p) =>
    write(p.sessionId, (r) => stage(r, p.paths).then(() => done)),
  );
  router.register('git.unstage', (p) =>
    write(p.sessionId, (r) => unstage(r, p.paths).then(() => done)),
  );
  router.register('git.discard', (p) => {
    const run = (r: Repo) =>
      discard(r, p.paths, {
        ...(p.dryRun === undefined ? {} : { dryRun: p.dryRun }),
        ...(p.trash === undefined ? {} : { trash: p.trash }),
        ...(deps.host ? { host: deps.host } : {}),
        ...(deps.trash ? { env: deps.trash } : {}),
      });
    return p.dryRun ? read(p.sessionId, run) : write(p.sessionId, run);
  });
  router.register('git.diff', (p) =>
    read(p.sessionId, (r) =>
      readDiff(r, p.path, {
        ...(p.staged === undefined ? {} : { staged: p.staged }),
        ...(p.commit === undefined ? {} : { commit: p.commit }),
        ...(p.orig === undefined ? {} : { orig: p.orig }),
      }),
    ),
  );
  router.register('git.applyHunk', (p) =>
    write(p.sessionId, (r) => applyHunk(r, p.path, p.hunk, p.action).then(() => done)),
  );
  router.register('git.commit', (p) =>
    write(p.sessionId, (r) =>
      commit(r, {
        summary: p.summary,
        amend: p.amend,
        ...(p.description === undefined ? {} : { description: p.description }),
      }),
    ),
  );
  router.register('git.branches', (p) =>
    read(p.sessionId, async (r) => ({ branches: await listBranches(r) })),
  );
  router.register('git.checkout', (p) =>
    write(p.sessionId, (r) =>
      checkout(r, {
        branch: p.branch,
        ...(p.remote === undefined ? {} : { remote: p.remote }),
      }).then(() => done),
    ),
  );
  router.register('git.createBranch', (p) =>
    write(p.sessionId, (r) =>
      createBranch(r, {
        name: p.name,
        checkout: p.checkout,
        ...(p.from === undefined ? {} : { from: p.from }),
      }).then(() => done),
    ),
  );
  router.register('git.deleteBranch', (p) =>
    write(p.sessionId, (r) => deleteBranch(r, p.name).then(() => done)),
  );
  router.register('git.fetch', (p) => write(p.sessionId, (r) => fetchAll(r).then(() => done)));
  router.register('git.pull', (p) => write(p.sessionId, (r) => pull(r).then(() => done)));
  router.register('git.push', (p) =>
    write(p.sessionId, (r) =>
      push(r, p.publish === undefined ? {} : { publish: p.publish }).then(() => done),
    ),
  );
  router.register('git.log', (p) => read(p.sessionId, (r) => readLog(r, p.skip, p.limit)));
  router.register('git.show', (p) => read(p.sessionId, (r) => showCommit(r, p.sha)));
  router.register('git.stash', (p) =>
    write(p.sessionId, (r) =>
      stash(r, {
        includeUntracked: p.includeUntracked,
        ...(p.message === undefined ? {} : { message: p.message }),
      }),
    ),
  );
  router.register('git.stashList', (p) =>
    read(p.sessionId, async (r) => ({ stashes: await listStashes(r) })),
  );
  router.register('git.stashApply', (p) =>
    write(p.sessionId, (r) =>
      applyStash(r, { index: p.index, expect: p.expect, pop: p.pop }).then(() => done),
    ),
  );
  router.register('git.stashDrop', (p) =>
    write(p.sessionId, (r) => dropStash(r, { index: p.index, expect: p.expect }).then(() => done)),
  );
  router.register('git.continue', (p) =>
    write(p.sessionId, (r) => continueSequence(r).then(() => done)),
  );
  router.register('git.abort', (p) => write(p.sessionId, (r) => abortSequence(r).then(() => done)));

  return { close: () => watches.close() };
};
