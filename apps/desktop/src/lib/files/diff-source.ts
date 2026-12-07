import type { BaselineSource } from '@threadgarden/protocol';

/**
 * What a git diff tab compares (Git panel spec, "Diff tabs from the panel"):
 * the worktree against the index (`git:unstaged`), the index against HEAD
 * (`git:staged`), or a commit against its first parent (`git:commit:<sha>`).
 */
export type GitDiffSource = 'git:unstaged' | 'git:staged' | `git:commit:${string}`;

/**
 * A diff the Git panel opens (`Workspace.openGitDiff`): `path` relative to
 * the repository's top (`git.diff`'s), `orig` a renamed file's earlier path
 * in a commit.
 */
export type GitDiffTarget = { path: string; orig?: string; source: GitDiffSource };

/** What a diff tab compares: the files ones (`edited`, `sinceStart`) or a git one. */
export type DiffSource = BaselineSource | GitDiffSource;

const COMMIT = 'git:commit:';
const SHA = /^[0-9a-f]{4,64}$/;

export const isGitSource = (v: unknown): v is GitDiffSource =>
  v === 'git:unstaged' ||
  v === 'git:staged' ||
  (typeof v === 'string' && v.startsWith(COMMIT) && SHA.test(v.slice(COMMIT.length)));

export const isDiffSource = (v: unknown): v is DiffSource =>
  v === 'edited' || v === 'sinceStart' || isGitSource(v);

/** The commit a `git:commit:<sha>` source shows; null for the others. */
export const commitOfSource = (s: DiffSource): string | null =>
  s.startsWith(COMMIT) ? s.slice(COMMIT.length) : null;

/** What the tab says it compares, beside the file's name. */
export const diffSourceText = (s: DiffSource): string => {
  switch (s) {
    case 'edited':
      return 'Edited in this chat';
    case 'sinceStart':
      return 'Since this chat started';
    case 'git:unstaged':
      return 'Unstaged';
    case 'git:staged':
      return 'Staged';
    default:
      return `Commit ${(commitOfSource(s) ?? '').slice(0, 7)}`;
  }
};
