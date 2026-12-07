/**
 * `git.stash`, `git.stashList`, `git.stashApply` and `git.stashDrop`. A
 * stash is named by its index and checked by its sha: `stash@{index}` must
 * still be the stash `expect` names (`git rev-parse`), else `STALE`, so a
 * list that moved never applies or drops another stash. An apply that
 * conflicts is `CONFLICT` and keeps the stash (a pop drops it only after a
 * clean apply).
 */
import { GIT_ERRORS, type GitStash } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError } from '../files/git.js';
import { failure, gitWords, type Repo } from './repo.js';

/** The stash ref's sha now, or null when there is none. */
const stashTip = (repo: Repo): Promise<string | null> => repo.revParse('refs/stash');

/** `git.stash`; nothing to stash is `stashed: false`. */
export const stash = (
  repo: Repo,
  p: { message?: string; includeUntracked: boolean },
): Promise<{ stashed: boolean; sha?: string }> =>
  repo.write(async () => {
    try {
      const before = await stashTip(repo);
      await repo.git(
        [
          'stash',
          'push',
          ...(p.includeUntracked ? ['--include-untracked'] : []),
          ...(p.message ? [`--message=${p.message}`] : []),
        ],
        { kind: 'hooks', wantOutput: true },
      );
      const after = await stashTip(repo);
      return after !== null && after !== before
        ? { stashed: true, sha: after }
        : { stashed: false };
    } catch (err) {
      throw failure(err);
    }
  });

/** The stashes, newest first; no lane (the caller holds one). */
const stashesNow = async (repo: Repo): Promise<GitStash[]> => {
  if ((await stashTip(repo)) === null) return [];
  const out = await repo.text([
    '-c',
    'log.showSignature=false',
    'stash',
    'list',
    '--format=%H%x00%ct%x00%gs%x00',
  ]);
  const fields = out.split('\0');
  const stashes: GitStash[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const sha = fields[i]!.replace(/^\n/, '');
    const index = stashes.length;
    stashes.push({
      index,
      name: `stash@{${index}}`,
      sha,
      message: fields[i + 2]!,
      time: Number(fields[i + 1]) * 1000,
    });
  }
  return stashes;
};

/** `git.stashList`. */
export const listStashes = (repo: Repo): Promise<GitStash[]> =>
  repo.read(async () => {
    try {
      return await stashesNow(repo);
    } catch (err) {
      throw failure(err);
    }
  });

const stale = (index: number): ServiceError =>
  new ServiceError(
    GIT_ERRORS.stale,
    `stash@{${index}} is another stash now. Look at the list again.`,
  );

/** `stash@{index}`'s full sha, which must be the stash `expect` names; else `STALE`. */
const checked = async (repo: Repo, index: number, expect: string): Promise<string> => {
  const sha = await repo.revParse(`stash@{${index}}`);
  if (sha === null || !sha.startsWith(expect)) throw stale(index);
  return sha;
};

/** `git.stashApply`; `pop` drops it once it applied cleanly. */
export const applyStash = (
  repo: Repo,
  p: { index: number; expect: string; pop: boolean },
): Promise<void> =>
  repo.write(async () => {
    const sha = await checked(repo, p.index, p.expect);
    try {
      await repo.git(['stash', 'apply', sha], { kind: 'hooks', wantOutput: true });
    } catch (err) {
      if (err instanceof GitError && err.reason === 'exit') {
        const conflicted = (await repo.text(['ls-files', '-u']).catch(() => '')).trim() !== '';
        if (conflicted) throw new ServiceError(GIT_ERRORS.conflict, gitWords(err));
      }
      throw failure(err);
    }
    if (!p.pop) return;
    try {
      // Applying moved nothing in the list, but find it by its sha all the same.
      const at = (await stashesNow(repo)).find((s) => s.sha === sha);
      if (at) await repo.git(['stash', 'drop', '-q', at.name], { kind: 'hooks' });
    } catch (err) {
      throw failure(err);
    }
  });

/** `git.stashDrop`. */
export const dropStash = (repo: Repo, p: { index: number; expect: string }): Promise<void> =>
  repo.write(async () => {
    await checked(repo, p.index, p.expect);
    try {
      await repo.git(['stash', 'drop', '-q', `stash@{${p.index}}`], { kind: 'hooks' });
    } catch (err) {
      throw failure(err);
    }
  });
