import { z } from 'zod';
import { FILE_TEXT_MAX, FilePathSchema } from './files.js';

/**
 * Git in a chat (0.16.0, no protocol bump): the Git panel's status, staging,
 * hunks, commits, branches, remotes, history and stashes, on the repository
 * that holds the chat's folder. Design:
 * docs/superpowers/specs/2026-12-07-git-panel-design.md.
 *
 * Paths here are relative to the repository's top (`repoRoot`), with `/`
 * separators on every platform, unlike `files.*` (relative to the chat's
 * folder). `GitStatus.chatPrefix` says where the chat's folder is. Every
 * method fails with `NOT_A_REPO` when the chat's folder is in no repository.
 */

/** Advertised in `hello` by a service that serves `git.*` (added without a protocol bump, like `files-manage`). */
export const GIT_CAPABILITY = 'git';

export const GIT_ERRORS = {
  /** The chat's folder is in no git repository (or one git won't trust). */
  notARepo: 'NOT_A_REPO',
  /** `git.applyHunk`: the file changed since the diff the hunk came from; ask for the diff again. */
  stale: 'STALE',
  /** `git.commit`: a hook refused; the message is its output (at most `GIT_OUTPUT_MAX`). */
  hookFailed: 'HOOK_FAILED',
  /** `git.checkout`: local changes would be overwritten; the message is git's, with its file list. */
  dirty: 'DIRTY',
  /** `git.fetch`, `.pull`, `.push`: the remote wants a login the machine doesn't have. */
  auth: 'AUTH',
  /** `git.pull` with no pull strategy configured, and the branches have diverged. */
  diverged: 'DIVERGED',
  /** Another git holds the repository's lock (`index.lock`), or one was left behind. */
  locked: 'LOCKED',
  /** git refused or failed otherwise; the message is git's own, trimmed. */
  failed: 'GIT_FAILED',
} as const;

/** Most of git's or a hook's output an error message carries, in characters. */
export const GIT_OUTPUT_MAX = 64 * 1024;
/** Most entries `git.status` lists; the rest are cut (`truncated`). */
export const GIT_STATUS_MAX = 5000;
/** Most commits one `git.log` page holds. */
export const GIT_LOG_MAX = 500;
/** Longest commit summary, and longest description. */
export const GIT_SUMMARY_MAX = 1000;
export const GIT_DESCRIPTION_MAX = 64 * 1024;

/** A commit's sha (full, or abbreviated to at least 4). */
export const GitShaSchema = z.string().regex(/^[0-9a-f]{4,64}$/);

/**
 * A branch or ref name as given to git. Never starts with `-`, since it is an
 * argument; git checks the rest itself (`git check-ref-format`).
 */
export const GitRefNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^-\s]/, 'Must not start with a dash or a space');

/**
 * One side of a file in `git status`: the index (staged, against HEAD) or the
 * worktree (unstaged, against the index). An untracked file is `untracked`
 * on both sides, an ignored one `ignored` on both. For a conflicted file
 * (`conflicted`), each side says what that side did: `added`, `deleted` or
 * `modified`.
 */
export const GitFileStateSchema = z.enum([
  'unmodified',
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'ignored',
  'typechange',
]);
export type GitFileState = z.infer<typeof GitFileStateSchema>;

/** A changed file. `orig`: where a renamed or copied file came from. */
export const GitEntrySchema = z.object({
  path: FilePathSchema,
  orig: FilePathSchema.optional(),
  index: GitFileStateSchema,
  worktree: GitFileStateSchema,
  conflicted: z.boolean(),
});
export type GitEntry = z.infer<typeof GitEntrySchema>;

/** A merge, rebase or cherry-pick that stopped midway (`none`: nothing in progress). */
export const GitSequenceStateSchema = z.enum(['none', 'merging', 'rebasing', 'cherry-picking']);
export type GitSequenceState = z.infer<typeof GitSequenceStateSchema>;

/**
 * `git.status`: the repository as the Git panel and the Files tree show it.
 *
 * - `repoRoot`: the repository's top, an absolute path on the chat's machine.
 * - `chatPrefix`: the chat's folder relative to `repoRoot`; `''` at the top.
 *   An entry is inside the chat's folder when its path is `chatPrefix` or
 *   under it.
 * - `branch`: null on a detached HEAD. `head`: HEAD's sha; null in a
 *   repository with no commits yet.
 * - `upstream`: the branch's upstream (`origin/main`), null when it has none;
 *   `ahead` and `behind` count against it (0 without one).
 * - `headPushed`: HEAD is already on the upstream (amending it would need a
 *   force push).
 * - `rebaseStep`: while rebasing, how far it is. `stateRef`: what the
 *   merge, rebase or cherry-pick is about (a branch name when git knows it,
 *   else a short sha). `mergeMessage`: the prepared message (`MERGE_MSG`)
 *   while merging or cherry-picking, for the commit box.
 * - `entries`: at most `GIT_STATUS_MAX`, the rest cut (`truncated`).
 */
export const GitStatusSchema = z.object({
  repoRoot: z.string(),
  chatPrefix: FilePathSchema,
  branch: z.string().nullable(),
  head: GitShaSchema.nullable(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  headPushed: z.boolean(),
  state: GitSequenceStateSchema,
  rebaseStep: z
    .object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
    .optional(),
  stateRef: z.string().optional(),
  mergeMessage: z.string().max(GIT_DESCRIPTION_MAX).optional(),
  entries: z.array(GitEntrySchema),
  truncated: z.boolean(),
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

/**
 * A hunk of a diff, as `git.applyHunk` names it: its ranges from the `@@`
 * header, and `hash`, the sha1 (hex) of its lines: every line after the
 * header, each with its ` `, `-`, `+` or `\` mark, joined with `\n` (a CRLF
 * file's lines keep their `\r`). A hunk whose file changed since no longer
 * matches (`STALE`).
 */
export const GitHunkIdSchema = z.object({
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  hash: z.string().regex(/^[0-9a-f]{40}$/),
});
export type GitHunkId = z.infer<typeof GitHunkIdSchema>;

export const GitHunkSchema = z.object({
  id: GitHunkIdSchema,
  /** The `@@ -a,b +c,d @@ …` line. */
  header: z.string(),
  /** The lines after it, each with its mark (as hashed for `id.hash`). */
  lines: z.array(z.string()),
});
export type GitHunk = z.infer<typeof GitHunkSchema>;

/**
 * `git.diff`: one file's changes, by hunk, with both sides' text for a
 * side-by-side view. A side's text is null when the file is absent there
 * (added or deleted), binary, or bigger than `FILE_TEXT_MAX`. `binary`: no
 * hunks to show. `orig`: a renamed file's earlier path.
 */
export const GitDiffSchema = z.object({
  path: FilePathSchema,
  orig: FilePathSchema.optional(),
  binary: z.boolean(),
  oldText: z.string().max(FILE_TEXT_MAX).nullable(),
  newText: z.string().max(FILE_TEXT_MAX).nullable(),
  hunks: z.array(GitHunkSchema),
});
export type GitDiff = z.infer<typeof GitDiffSchema>;

/** A commit in `git.log`. `time`: when it was authored (ms). */
export const GitCommitSchema = z.object({
  sha: GitShaSchema,
  /** The first is the one it follows; a merge has two or more. */
  parents: z.array(GitShaSchema),
  author: z.string(),
  email: z.string(),
  time: z.number(),
  /** The message's first line. */
  summary: z.string(),
});
export type GitCommit = z.infer<typeof GitCommitSchema>;

/** A file a commit changed (`git.show`), with what happened to it. */
export const GitCommitFileSchema = z.object({
  path: FilePathSchema,
  orig: FilePathSchema.optional(),
  state: GitFileStateSchema,
});
export type GitCommitFile = z.infer<typeof GitCommitFileSchema>;

/** `git.show`: a commit with its whole message and its files. */
export const GitCommitDetailSchema = GitCommitSchema.extend({
  message: z.string(),
  files: z.array(GitCommitFileSchema),
});
export type GitCommitDetail = z.infer<typeof GitCommitDetailSchema>;

/**
 * A branch in `git.branches`. A local one has `remote` null. A remote-only
 * one (no local branch of that name, listed after a fetch) has `remote` set
 * (`origin`) and `name` without the remote's prefix (`feature/x`, not
 * `origin/feature/x`), `upstream` null, 0 and 0, never `current`; checking
 * it out makes the local tracking branch.
 */
export const GitBranchSchema = z.object({
  name: z.string(),
  remote: z.string().nullable(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  current: z.boolean(),
});
export type GitBranch = z.infer<typeof GitBranchSchema>;

/** A stash: `index` as in `stash@{index}` (`name`), newest 0. `time`: when it was made (ms). */
export const GitStashSchema = z.object({
  index: z.number().int().nonnegative(),
  name: z.string(),
  message: z.string(),
  time: z.number(),
});
export type GitStash = z.infer<typeof GitStashSchema>;

/** `git.changed`: the chat's repository changed (HEAD, the index, refs, or one of the service's own git writes). */
export const GitChangedEventSchema = z.object({ sessionId: z.string() });

const chat = { sessionId: z.string() };
const sessionOnly = z.object(chat);
const done = z.object({});
const paths = z.array(FilePathSchema).min(1).max(GIT_STATUS_MAX);
const m = <P extends z.ZodType, R extends z.ZodType>(params: P, result: R) => ({ params, result });

/**
 * The `git.*` methods, spread into `methods`. Behind the `git` capability;
 * open to paired devices. Errors: `GIT_ERRORS`, plus `NO_PROJECT`,
 * `OUTSIDE_PROJECT` and `TRASH_FAILED` (`FILES_ERRORS`) where said.
 */
export const gitMethods = {
  'git.status': m(sessionOnly, GitStatusSchema),
  /** Stages files (all of a file's changes, an untracked file added, a deleted one removed). */
  'git.stage': m(z.object({ ...chat, paths }), done),
  /** Unstages files (back to HEAD in the index; in a repository with no commits, out of it). */
  'git.unstage': m(z.object({ ...chat, paths }), done),
  /**
   * Discards unstaged changes: a tracked file goes back to its staged
   * version, an untracked one is deleted as `files.delete` deletes it.
   * `dryRun`: only says where the untracked ones would go (`trashed`),
   * touching nothing. `trash`: what the confirm promised; `true`: the bin, or
   * `TRASH_FAILED` when it can't take them; `false`: for good; not given: the
   * bin where the machine has one, else for good. `OUTSIDE_PROJECT` for a
   * path outside the chat's folder.
   */
  'git.discard': m(
    z.object({ ...chat, paths, dryRun: z.boolean().optional(), trash: z.boolean().optional() }),
    z.object({ trashed: z.boolean() }),
  ),
  /**
   * One file's diff: unstaged (the worktree against the index), `staged` (the
   * index against HEAD), or a `commit`'s (against its first parent).
   * `context`: lines around each change (git's default, 3, when not given).
   */
  'git.diff': m(
    z
      .object({
        ...chat,
        path: FilePathSchema,
        staged: z.boolean().optional(),
        commit: GitShaSchema.optional(),
        context: z.number().int().nonnegative().max(10_000).optional(),
      })
      .refine((p) => !(p.staged && p.commit !== undefined), 'A diff is staged or of a commit'),
    GitDiffSchema,
  ),
  /**
   * Stages or unstages one hunk, or discards it from the worktree. `stage`
   * and `discard` take a hunk of the unstaged diff, `unstage` one of the
   * staged diff. `STALE` when the hunk is no longer in that diff;
   * `OUTSIDE_PROJECT` for a file outside the chat's folder.
   */
  'git.applyHunk': m(
    z.object({
      ...chat,
      path: FilePathSchema,
      hunk: GitHunkIdSchema,
      action: z.enum(['stage', 'unstage', 'discard']),
    }),
    done,
  ),
  /**
   * Commits the index (hooks run; never `--no-verify`). While merging, this
   * concludes the merge. `HOOK_FAILED` with the hook's output.
   */
  'git.commit': m(
    z.object({
      ...chat,
      summary: z.string().trim().min(1).max(GIT_SUMMARY_MAX),
      description: z.string().max(GIT_DESCRIPTION_MAX).optional(),
      amend: z.boolean(),
    }),
    z.object({ sha: GitShaSchema }),
  ),
  /** Local branches, then remote-only ones. */
  'git.branches': m(sessionOnly, z.object({ branches: z.array(GitBranchSchema) })),
  /** Switches to a branch (a remote-only one: its new local tracking branch). `DIRTY` with git's list. */
  'git.checkout': m(z.object({ ...chat, branch: GitRefNameSchema }), done),
  /** Makes a branch at `from` (HEAD when not given), and switches to it with `checkout`. */
  'git.createBranch': m(
    z.object({
      ...chat,
      name: GitRefNameSchema,
      from: GitRefNameSchema.optional(),
      checkout: z.boolean(),
    }),
    done,
  ),
  /** Deletes a fully merged branch (`-d` only); git's refusal comes back as it is (`GIT_FAILED`). */
  'git.deleteBranch': m(z.object({ ...chat, name: GitRefNameSchema }), done),
  'git.fetch': m(sessionOnly, done),
  /** Pulls with the user's pull strategy; with none set, fast-forward only (`DIVERGED`). */
  'git.pull': m(sessionOnly, done),
  /** Pushes the branch (never forced). `publish`: sets its upstream on the default remote first. */
  'git.push': m(z.object({ ...chat, publish: z.boolean().optional() }), done),
  /** The current branch's commits, newest first; `more`: there are older ones. */
  'git.log': m(
    z.object({
      ...chat,
      skip: z.number().int().nonnegative(),
      limit: z.number().int().positive().max(GIT_LOG_MAX),
    }),
    z.object({ commits: z.array(GitCommitSchema), more: z.boolean() }),
  ),
  'git.show': m(z.object({ ...chat, sha: GitShaSchema }), GitCommitDetailSchema),
  'git.stash': m(
    z.object({
      ...chat,
      message: z.string().max(GIT_SUMMARY_MAX).optional(),
      includeUntracked: z.boolean(),
    }),
    done,
  ),
  'git.stashList': m(sessionOnly, z.object({ stashes: z.array(GitStashSchema) })),
  /** Applies a stash; `pop` also drops it (git keeps it when the apply conflicts). */
  'git.stashApply': m(
    z.object({ ...chat, index: z.number().int().nonnegative(), pop: z.boolean() }),
    done,
  ),
  'git.stashDrop': m(z.object({ ...chat, index: z.number().int().nonnegative() }), done),
  /** Continues the rebase or cherry-pick in progress, keeping its message. */
  'git.continue': m(sessionOnly, done),
  /** Aborts the merge, rebase or cherry-pick in progress. */
  'git.abort': m(sessionOnly, done),
} as const;

export type GitMethodName = keyof typeof gitMethods;

/** Every `git.*` method's name. */
export const GIT_METHODS = Object.keys(gitMethods) as GitMethodName[];
