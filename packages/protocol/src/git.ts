import { z } from 'zod';
import { FILE_PATH_MAX, FILE_TEXT_MAX } from './files.js';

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
 *
 * Rules for the service (binding; each method's comment adds its own):
 * - git runs by its full path with `cleanEnv`, `-c safe.directory=` and
 *   `GIT_LITERAL_PATHSPECS=1`, and every path comes after `--`. Writes for one
 *   repository run one at a time; a read waits for a running write. Writes
 *   set `GIT_TERMINAL_PROMPT=0`, drop `GIT_ASKPASS` and `SSH_ASKPASS`, and run
 *   SSH in `BatchMode`. Fetch, pull and push get 2 minutes.
 * - Never a force push, `--no-verify`, `reset --hard` or `branch -D`.
 * - Stage, unstage and discard pass their paths on stdin:
 *   `--pathspec-from-file=- --pathspec-file-nul`.
 * - `git.diff` and `git.discard` serve only paths that status lists or that
 *   git tracks; never `--no-index` on an arbitrary path.
 * - After each of its own writes the service sends `git.changed`.
 */

/** Advertised in `hello` by a service that serves `git.*` (added without a protocol bump, like `files-manage`). */
export const GIT_CAPABILITY = 'git';

export const GIT_ERRORS = {
  /** The chat's folder is in no git repository (or one git won't trust). */
  notARepo: 'NOT_A_REPO',
  /**
   * What the client named is no longer there: `git.applyHunk`'s hunk is not
   * in the file's diff now (ask for the diff again), or `git.stashApply` /
   * `git.stashDrop`'s stash is no longer `stash@{index}` (ask for the list again).
   */
  stale: 'STALE',
  /** `git.commit`: a hook refused; the message is its output, its last `GIT_OUTPUT_MAX` characters. */
  hookFailed: 'HOOK_FAILED',
  /**
   * `git.checkout`: local changes, or untracked files, would be overwritten;
   * the message is git's, with its file list. (Stash and switch then stashes
   * with `includeUntracked: true`.)
   */
  dirty: 'DIRTY',
  /** `git.fetch`, `.pull`, `.push`: the remote wants a login the machine doesn't have. */
  auth: 'AUTH',
  /** `git.pull` with no pull strategy configured, and the branches have diverged. */
  diverged: 'DIVERGED',
  /**
   * `git.pull` stopped on conflicts (a merge or rebase is now in progress), or
   * `git.stashApply`'s changes conflict (the stash is kept). `git.status`
   * shows the conflicted files and the state.
   */
  conflict: 'CONFLICT',
  /** `git.push`: the remote has commits the branch hasn't (not a fast-forward). */
  rejected: 'REJECTED',
  /** Another git holds the repository's lock (`index.lock`), or one was left behind. */
  locked: 'LOCKED',
  /** git refused or failed otherwise; the message is git's own, trimmed. */
  failed: 'GIT_FAILED',
} as const;

/** Most of git's or a hook's output an error message carries, in characters (the end is kept). */
export const GIT_OUTPUT_MAX = 64 * 1024;
/** Most entries `git.status` lists; the rest are cut (`truncated`). */
export const GIT_STATUS_MAX = 5000;
/** Most commits one `git.log` page holds. */
export const GIT_LOG_MAX = 500;
/** Most files `git.show` lists; the rest are cut (`truncated`). */
export const GIT_SHOW_FILES_MAX = 5000;
/** Most hunks `git.diff` gives; the rest are cut (`hunksTruncated`). */
export const GIT_DIFF_HUNKS_MAX = 2000;
/** Longest commit summary or stash message, and longest description. */
export const GIT_SUMMARY_MAX = 1000;
export const GIT_DESCRIPTION_MAX = 64 * 1024;

/** A commit's sha (full, or abbreviated to at least 4). */
export const GitShaSchema = z.string().regex(/^[0-9a-f]{4,64}$/);

/**
 * A branch, remote or ref name as given to git. Never starts with `-`, since
 * it is an argument; git checks the rest itself (`git check-ref-format`).
 */
export const GitRefNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^-\s]/, 'Must not start with a dash or a space');

const segmentsOk = (p: string): boolean =>
  p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** Why `p` can't be a path in the repository; null when it can. */
const gitPathProblem = (p: string): string | null => {
  if (p === '') return 'Empty';
  if (p.includes('\0')) return 'Contains NUL';
  if (p.includes('\\')) return 'Contains a backslash';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'Absolute';
  if (p.startsWith('-') || p.startsWith(':')) return "Starts with '-' or ':'";
  if (!segmentsOk(p)) return "Has an empty, '.' or '..' part";
  return null;
};

/**
 * A file's path in the repository, relative to its top with `/` separators.
 * Refused: empty, `.` / `..` / empty parts, absolute or drive paths, `\`,
 * NUL, and a leading `-` or `:` (an option, or pathspec magic).
 */
export const GitPathSchema = z
  .string()
  .max(FILE_PATH_MAX)
  .superRefine((p, ctx) => {
    const problem = gitPathProblem(p);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/**
 * The chat's folder relative to the repository's top: `''` at the top, else
 * `/`-separated parts, none empty, `.` or `..`, no `\`, no leading or
 * trailing `/`.
 */
export const GitPrefixSchema = z
  .string()
  .max(FILE_PATH_MAX)
  .refine((p) => p === '' || (!p.includes('\\') && !p.includes('\0') && segmentsOk(p)), {
    message: 'Not a normalised folder path',
  });

/** One line: no line breaks (a commit summary, a stash message). */
const oneLine = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\r\n]*$/, 'One line only');

/**
 * One side of a file in `git status`: the index (staged, against HEAD) or the
 * worktree (unstaged, against the index). An untracked file is `untracked`
 * on both sides, an ignored one `ignored` on both. A file deleted in the
 * index whose path is on disk again (porcelain's `D.` plus `?`) is one entry:
 * `index: 'deleted', worktree: 'untracked'`. For a conflicted file
 * (`conflicted`), each side says what that side did: both modified `UU`
 * `modified`/`modified`; both added `AA` `added`/`added`; deleted by us `DU`
 * `deleted`/`modified`; deleted by them `UD` `modified`/`deleted`; added by
 * us `AU` `added`/`unmodified`; added by them `UA` `unmodified`/`added`;
 * both deleted `DD` `deleted`/`deleted`.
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

/**
 * A changed file, one entry per path. `orig`: where a renamed or copied file
 * came from (staged renames only: git finds those in the index).
 */
export const GitEntrySchema = z.object({
  path: GitPathSchema,
  orig: GitPathSchema.optional(),
  index: GitFileStateSchema,
  worktree: GitFileStateSchema,
  conflicted: z.boolean(),
});
export type GitEntry = z.infer<typeof GitEntrySchema>;

/**
 * A sequence that stopped midway: a merge, rebase, cherry-pick, revert, or
 * `git am` (`applying`); `none`: nothing in progress.
 */
export const GitSequenceStateSchema = z.enum([
  'none',
  'merging',
  'rebasing',
  'cherry-picking',
  'reverting',
  'applying',
]);
export type GitSequenceState = z.infer<typeof GitSequenceStateSchema>;

/**
 * `git.status`: the repository as the Git panel and the Files tree show it.
 * Built from `git status --porcelain=v2 -z --branch -uall` (every untracked
 * file its own entry, never a folder).
 *
 * - `repoRoot`: the repository's top, an absolute path on the chat's machine.
 * - `chatPrefix`: the chat's folder relative to `repoRoot`; `''` at the top.
 *   An entry is inside the chat's folder when its path is under it.
 * - `branch`: null on a detached HEAD. `head`: HEAD's sha; null in a
 *   repository with no commits yet.
 * - `upstream`: the branch's upstream (`origin/main`), null when it has none;
 *   `ahead` and `behind` count against it (0 without one, or when it is
 *   gone). `upstreamGone`: an upstream is set but its remote-tracking ref is
 *   gone (deleted on the remote and pruned).
 * - `defaultRemote`: where Publish pushes: `origin`, else the only remote;
 *   null when there is none or no single one.
 * - `headPushed`: HEAD is reachable from a remote-tracking ref
 *   (`git branch -r --contains HEAD` lists one), so amending it would need a
 *   force push; false with no remote.
 * - `rebaseStep`: while rebasing (or applying), how far it is. `stateRef`:
 *   what the sequence is about (a branch name when git knows it, else a
 *   short sha). `mergeMessage`: the prepared message (`MERGE_MSG`) while
 *   merging, cherry-picking or reverting, for the commit box.
 * - `entries`: the chat's folder first, then the rest of the repository,
 *   each by path; at most `GIT_STATUS_MAX`, the rest cut (`truncated`), so
 *   the cut falls elsewhere first.
 */
export const GitStatusSchema = z.object({
  repoRoot: z.string(),
  chatPrefix: GitPrefixSchema,
  branch: z.string().nullable(),
  head: GitShaSchema.nullable(),
  upstream: z.string().nullable(),
  upstreamGone: z.boolean(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  defaultRemote: z.string().nullable(),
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
 * header, each with its ` `, `-`, `+` or `\` mark (`\ No newline at end of
 * file` included), joined with `\n` (a CRLF file's lines keep their `\r`).
 * Hunks are always cut with git's default 3 lines of context.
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

/** A file mode as git writes it (`100644`, `100755`, `120000`, `160000`). */
export const GitModeSchema = z.string().regex(/^[0-7]{6}$/);

/**
 * `git.diff`: one file's changes, by hunk, with both sides' text for a
 * side-by-side view.
 *
 * - `oldText` / `newText`: null when the file is absent on that side (added
 *   or deleted), binary, or `tooLarge` (a side bigger than `FILE_TEXT_MAX`:
 *   no texts and no hunks).
 * - `oldMode` / `newMode`: each side's mode, null where the file is absent;
 *   a change of mode alone has no hunks but different modes.
 * - `binary`: no hunks to show.
 * - `hunks`: at most `GIT_DIFF_HUNKS_MAX`, the rest cut (`hunksTruncated`).
 * - `orig`: a renamed file's earlier path.
 *
 * The texts are as git stores them on each side. Under `core.autocrlf` (or
 * other filters) the two may differ in line endings where git sees no
 * change, so the app shows the hunks from here and never diffs the texts
 * itself to act on hunks.
 */
export const GitDiffSchema = z.object({
  path: GitPathSchema,
  orig: GitPathSchema.optional(),
  binary: z.boolean(),
  tooLarge: z.boolean(),
  oldMode: GitModeSchema.nullable(),
  newMode: GitModeSchema.nullable(),
  oldText: z.string().max(FILE_TEXT_MAX).nullable(),
  newText: z.string().max(FILE_TEXT_MAX).nullable(),
  hunks: z.array(GitHunkSchema).max(GIT_DIFF_HUNKS_MAX),
  hunksTruncated: z.boolean(),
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

/** A file a commit changed (`git.show`), with what happened to it; `orig` for a rename or copy. */
export const GitCommitFileSchema = z.object({
  path: GitPathSchema,
  orig: GitPathSchema.optional(),
  state: GitFileStateSchema,
});
export type GitCommitFile = z.infer<typeof GitCommitFileSchema>;

/**
 * `git.show`: a commit with its whole message and its files (against its
 * first parent, renames found), at most `GIT_SHOW_FILES_MAX` (`truncated`).
 */
export const GitCommitDetailSchema = GitCommitSchema.extend({
  message: z.string(),
  files: z.array(GitCommitFileSchema).max(GIT_SHOW_FILES_MAX),
  truncated: z.boolean(),
});
export type GitCommitDetail = z.infer<typeof GitCommitDetailSchema>;

/**
 * A branch in `git.branches`. A local one has `remote` null. A remote-only
 * one (no local branch of that name, listed after a fetch) has `remote` set
 * (`origin`) and `name` without the remote's prefix (`feature/x`, not
 * `origin/feature/x`), `upstream` null, 0 and 0, never `current`; checking
 * it out (`git.checkout` with its `remote`) makes the local tracking branch.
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

/**
 * A stash: `index` as in `stash@{index}` (`name`), newest 0; `sha`: its
 * commit, which `git.stashApply` and `git.stashDrop` check (`expect`), since
 * the indexes shift. `time`: when it was made (ms).
 */
export const GitStashSchema = z.object({
  index: z.number().int().nonnegative(),
  name: z.string(),
  sha: GitShaSchema,
  message: z.string(),
  time: z.number(),
});
export type GitStash = z.infer<typeof GitStashSchema>;

/** `git.changed`: the chat's repository changed (HEAD, the index, refs, or one of the service's own git writes). */
export const GitChangedEventSchema = z.object({ sessionId: z.string() });

const chat = { sessionId: z.string() };
const sessionOnly = z.object(chat);
const done = z.object({});
const paths = z.array(GitPathSchema).min(1).max(GIT_STATUS_MAX);
const stashRef = { index: z.number().int().nonnegative(), expect: GitShaSchema };
const m = <P extends z.ZodType, R extends z.ZodType>(params: P, result: R) => ({ params, result });

/**
 * The `git.*` methods, spread into `methods`. Behind the `git` capability;
 * open to paired devices. Errors: `GIT_ERRORS`, plus `NO_PROJECT`,
 * `OUTSIDE_PROJECT` and `TRASH_FAILED` (`FILES_ERRORS`) where said. The
 * service's rules: the comment at the top of this file.
 */
export const gitMethods = {
  'git.status': m(sessionOnly, GitStatusSchema),
  /**
   * Stages files (all of a file's changes, an untracked file added, a deleted
   * one removed). A renamed entry's `path` covers its `orig` too.
   */
  'git.stage': m(z.object({ ...chat, paths }), done),
  /**
   * Unstages files (back to HEAD in the index; in a repository with no
   * commits, out of it). A renamed entry's `path` covers its `orig` too.
   */
  'git.unstage': m(z.object({ ...chat, paths }), done),
  /**
   * Discards unstaged changes: a tracked file goes back to its staged
   * version, an untracked one is deleted as `files.delete` deletes it.
   * `dryRun`: only says where the untracked ones would go (`trashed`),
   * touching nothing. `trash`: what the confirm promised; `true`: the bin, or
   * `TRASH_FAILED` when it can't take them; `false`: for good; not given: the
   * bin where the machine has one, else for good. `OUTSIDE_PROJECT` for a
   * path outside the chat's folder (the folder itself included).
   */
  'git.discard': m(
    z.object({ ...chat, paths, dryRun: z.boolean().optional(), trash: z.boolean().optional() }),
    z.object({ trashed: z.boolean() }),
  ),
  /**
   * One file's diff: unstaged (the worktree against the index), `staged` (the
   * index against HEAD), or a `commit`'s (against its first parent; `orig`:
   * a renamed file's earlier path, as `git.show` gave it). Always git's
   * default 3 lines of context, so hunk ids match `git.applyHunk`'s.
   */
  'git.diff': m(
    z
      .object({
        ...chat,
        path: GitPathSchema,
        staged: z.boolean().optional(),
        commit: GitShaSchema.optional(),
        orig: GitPathSchema.optional(),
      })
      .refine((p) => !(p.staged && p.commit !== undefined), 'A diff is staged or of a commit')
      .refine((p) => p.orig === undefined || p.commit !== undefined, '`orig` is for a commit'),
    GitDiffSchema,
  ),
  /**
   * Stages or unstages one hunk, or discards it from the worktree. `stage`
   * and `discard` take a hunk of the unstaged diff, `unstage` one of the
   * staged diff. The service diffs the file again itself and applies the
   * hunk with that id from its own fresh patch bytes, never from lines a
   * client sent; `STALE` when no hunk has the id. `OUTSIDE_PROJECT` for a
   * file outside the chat's folder.
   */
  'git.applyHunk': m(
    z.object({
      ...chat,
      path: GitPathSchema,
      hunk: GitHunkIdSchema,
      action: z.enum(['stage', 'unstage', 'discard']),
    }),
    done,
  ),
  /**
   * Commits the index (hooks run; never `--no-verify`). While merging,
   * cherry-picking or reverting, this concludes it. `HOOK_FAILED` with the
   * hook's output.
   */
  'git.commit': m(
    z.object({
      ...chat,
      summary: oneLine(GIT_SUMMARY_MAX).trim().min(1),
      description: z.string().max(GIT_DESCRIPTION_MAX).optional(),
      amend: z.boolean(),
    }),
    z.object({ sha: GitShaSchema }),
  ),
  /** Local branches, then remote-only ones. */
  'git.branches': m(sessionOnly, z.object({ branches: z.array(GitBranchSchema) })),
  /**
   * Switches to a local branch (`git switch <branch>`), or with `remote`
   * makes and switches to its local tracking branch
   * (`git switch -c <branch> --track <remote>/<branch>`). Always `git
   * switch`, never `git checkout <name>` (which could take a path). `DIRTY`
   * with git's list when changes or untracked files are in the way.
   */
  'git.checkout': m(
    z.object({ ...chat, branch: GitRefNameSchema, remote: GitRefNameSchema.optional() }),
    done,
  ),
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
  /**
   * Pulls with the user's pull strategy; with none set, fast-forward only
   * (`DIVERGED`). Stopped on conflicts: `CONFLICT`, the merge or rebase left
   * in progress for the panel.
   */
  'git.pull': m(sessionOnly, done),
  /**
   * Pushes the branch (never forced). `publish`: sets its upstream on
   * `defaultRemote` first. `REJECTED` when the remote has commits it hasn't.
   */
  'git.push': m(z.object({ ...chat, publish: z.boolean().optional() }), done),
  /**
   * The current branch's commits, newest first, `--topo-order` (a merge's
   * second parent's commits once, before the merge's parents). `more`: there
   * are older ones. Pages can overlap when history moved meanwhile: the app
   * keeps each sha once.
   */
  'git.log': m(
    z.object({
      ...chat,
      skip: z.number().int().nonnegative(),
      limit: z.number().int().positive().max(GIT_LOG_MAX),
    }),
    z.object({ commits: z.array(GitCommitSchema), more: z.boolean() }),
  ),
  'git.show': m(z.object({ ...chat, sha: GitShaSchema }), GitCommitDetailSchema),
  /**
   * Stashes the local changes (`includeUntracked`: untracked files too).
   * Nothing to stash is `stashed: false`, not an error; `sha`: the new stash.
   */
  'git.stash': m(
    z.object({
      ...chat,
      message: oneLine(GIT_SUMMARY_MAX).optional(),
      includeUntracked: z.boolean(),
    }),
    z.object({ stashed: z.boolean(), sha: GitShaSchema.optional() }),
  ),
  'git.stashList': m(sessionOnly, z.object({ stashes: z.array(GitStashSchema) })),
  /**
   * Applies `stash@{index}`, which must still be the stash `expect` (its sha,
   * `git rev-parse stash@{index}`), else `STALE`. `pop` also drops it; a
   * conflicting apply is `CONFLICT` and keeps it.
   */
  'git.stashApply': m(z.object({ ...chat, ...stashRef, pop: z.boolean() }), done),
  /** Drops `stash@{index}`, checked against `expect` as `git.stashApply` does. */
  'git.stashDrop': m(z.object({ ...chat, ...stashRef }), done),
  /**
   * Continues the rebase, cherry-pick, revert or `am` in progress, keeping
   * its message (`GIT_EDITOR=true`).
   */
  'git.continue': m(sessionOnly, done),
  /** Aborts the sequence in progress (a merge too). */
  'git.abort': m(sessionOnly, done),
} as const;

export type GitMethodName = keyof typeof gitMethods;

/** Every `git.*` method's name. */
export const GIT_METHODS = Object.keys(gitMethods) as GitMethodName[];
