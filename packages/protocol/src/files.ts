import { z } from 'zod';

/**
 * Files in a chat (protocol 17): browse, read and save the files of a chat's
 * project, the files it changed, and change notices for the files a client
 * has open. Design: docs/superpowers/specs/2026-12-04-files-in-chat-design.md.
 *
 * Every path is relative to the chat's working folder, with `/` separators
 * on every platform; `''` is the folder itself. The service resolves it
 * (symlinks too) and refuses anything that ends up outside the folder.
 */

/** Advertised in `hello` by a service that serves `files.*` (protocol 17). */
export const FILES_CAPABILITY = 'files';
/** Advertised besides `files` by a service that serves `files.format` (protocol 17). */
export const FILES_FORMAT_CAPABILITY = 'files-format';
/** Advertised besides `files` by a service that serves `files.resolve` (protocol 17). */
export const FILES_RESOLVE_CAPABILITY = 'files-resolve';
/** Advertised besides `files` by a service that serves `files.definition` (protocol 17). */
export const FILES_DEFINITION_CAPABILITY = 'files-definition';
/** Advertised besides `files` by a service that serves `files.blame` (protocol 17). */
export const FILES_BLAME_CAPABILITY = 'files-blame';
/**
 * Advertised besides `files` by a service that serves `files.rename`,
 * `files.delete` and `files.mkdir` (added in 0.15.2 without a protocol bump,
 * like `mcp-config`): a client hides or disables those actions without it.
 */
export const FILES_MANAGE_CAPABILITY = 'files-manage';

export const FILES_ERRORS = {
  notFound: 'NOT_FOUND',
  notAFolder: 'NOT_A_FOLDER',
  notAFile: 'NOT_A_FILE',
  /** The path resolves (symlinks included) to somewhere outside the chat's folder. */
  outsideProject: 'OUTSIDE_PROJECT',
  permission: 'PERMISSION',
  /** Bigger than `FILE_TEXT_MAX` (text) or `FILE_IMAGE_MAX` (images). */
  tooLarge: 'TOO_LARGE',
  /** `files.write`: the file is not the version the client loaded (or exists when `version` is null). */
  changedOnDisk: 'CHANGED_ON_DISK',
  /** The chat is unknown here, or has no working folder. */
  noProject: 'NO_PROJECT',
  /** `files.format`: the project's formatter or ESLint failed (the message is its first error line). */
  formatFailed: 'FORMAT_FAILED',
  /** `files.blame`: git failed or took too long (the message says which). */
  blameFailed: 'BLAME_FAILED',
  /** `files.rename` / `files.mkdir`: something is already at the path (never overwritten). */
  exists: 'EXISTS',
  /** `files.rename`: a folder can't go inside itself. */
  invalidName: 'INVALID_NAME',
  /** `files.delete`: the machine has a bin, and it refused the item (the message says why). Nothing was deleted. */
  trashFailed: 'TRASH_FAILED',
} as const;

/** Largest text file `files.read` returns and `files.write` accepts, in bytes (UTF-8). */
export const FILE_TEXT_MAX = 5 * 1024 * 1024;
/** Largest image `files.read` returns, in bytes. */
export const FILE_IMAGE_MAX = 10 * 1024 * 1024;
/** Most entries one `files.list` returns; the rest are cut (`truncated`). */
export const FILE_LIST_MAX = 5000;
/** Most paths one `files.watch` may hold for a chat. */
export const FILE_WATCH_MAX = 100;
/** Most paths one `files.resolve` answers. */
export const FILE_RESOLVE_MAX = 20;
/** Most targets one `files.definition` answers. */
export const FILE_DEFINITION_MAX = 20;
/** Longest relative path. */
export const FILE_PATH_MAX = 4096;

export const FilePathSchema = z.string().max(FILE_PATH_MAX);

/**
 * A file's version: opaque, compared for equality only. Changes whenever the
 * content may have changed (the service builds it from mtime, size and a hash).
 */
export const FileVersionSchema = z.string().min(1).max(200);

export const FileEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(['file', 'folder', 'symlink']),
  /** Bytes, for files. */
  size: z.number().int().nonnegative().optional(),
  mtimeMs: z.number(),
  /** Matched by the project's `.gitignore` (or is `.git` / `node_modules`): hidden unless "Show hidden". */
  ignored: z.boolean(),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const FileListingSchema = z.object({
  path: FilePathSchema,
  /** Folders first, then files, each by name. */
  entries: z.array(FileEntrySchema),
  truncated: z.boolean(),
});
export type FileListing = z.infer<typeof FileListingSchema>;

/** What `files.read` returns: text to show and edit, an image, or a note that it is neither. */
export const FileContentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    content: z.string(),
    version: FileVersionSchema,
    size: z.number().int().nonnegative(),
    /** The file's line ending; `files.write` content must use it again. */
    eol: z.enum(['lf', 'crlf']),
    /** Not valid UTF-8: shown with replacement characters, read-only. */
    lossy: z.boolean(),
  }),
  z.object({
    kind: z.literal('image'),
    mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']),
    base64: z.string(),
    version: FileVersionSchema,
    size: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('binary'),
    version: FileVersionSchema,
    size: z.number().int().nonnegative(),
  }),
]);
export type FileContent = z.infer<typeof FileContentSchema>;

export const ChangedFileSchema = z.object({
  path: FilePathSchema,
  change: z.enum(['modified', 'added', 'deleted']),
  /** When it last changed (ms), for "most recent first". */
  at: z.number(),
});
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

export const FileChangesSchema = z.object({
  /** Files changed by the chat's edit tool calls, its sub-agents' included (worktree paths left out). */
  edited: z.array(ChangedFileSchema),
  /**
   * Everything that differs from the commit checked out when the chat started
   * (or when the service first saw it: `since`), committed or not. Null when
   * the folder isn't a git repo.
   */
  sinceStart: z
    .object({
      commit: z.string(),
      since: z.number(),
      files: z.array(ChangedFileSchema),
    })
    .nullable(),
});
export type FileChanges = z.infer<typeof FileChangesSchema>;

/** Which earlier version a diff compares with. */
export const BaselineSourceSchema = z.enum(['edited', 'sinceStart']);
export type BaselineSource = z.infer<typeof BaselineSourceSchema>;

export const FileBaselineSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), content: z.string(), lossy: z.boolean() }),
  /** The file didn't exist before (an added file): compare with nothing. */
  z.object({ kind: z.literal('absent') }),
  /** No earlier version is known (an older chat's first edit not recorded). */
  z.object({ kind: z.literal('unknown') }),
  z.object({ kind: z.literal('binary') }),
]);
export type FileBaseline = z.infer<typeof FileBaselineSchema>;

/**
 * `files.format`: the content formatted by the project's own tools (its
 * formatter, then `eslint --fix` when it has ESLint). `content` null: no tool
 * applies to the file. `tools`: what ran, in order. `note`: a later tool
 * failed (ESLint after Prettier, say), so `content` is the earlier tools'
 * text and this says why the rest didn't run (the first failing tool is
 * `FORMAT_FAILED` instead).
 */
export const FileFormatResultSchema = z.object({
  content: z.string().max(FILE_TEXT_MAX).nullable(),
  tools: z.array(z.string()),
  note: z.string().max(1000).optional(),
});
export type FileFormatResult = z.infer<typeof FileFormatResultSchema>;

/**
 * `files.resolve`: the project's files whose path ends with the one asked for,
 * by whole parts (`components/X.tsx` matches `a/components/X.tsx`, never
 * `a/bcomponents/X.tsx`). The same list quick open searches. The path itself
 * comes first when it is there, then the shortest; at most `FILE_RESOLVE_MAX`.
 * Case is ignored where the machine's file system ignores it (Windows, macOS).
 * `more`: how many matches there are past `matches`, when there are any.
 */
export const FileResolveResultSchema = z.object({
  matches: z.array(FilePathSchema).max(FILE_RESOLVE_MAX),
  more: z.number().int().nonnegative().optional(),
});
export type FileResolveResult = z.infer<typeof FileResolveResultSchema>;

/** Where a name is defined: a file of the chat's folder, 1-based line and column, that line's text. */
export const FileDefinitionTargetSchema = z.object({
  path: FilePathSchema,
  line: z.number().int().positive(),
  /** In UTF-16 code units, as an editor counts. */
  column: z.number().int().positive(),
  preview: z.string().max(500),
});
export type FileDefinitionTarget = z.infer<typeof FileDefinitionTargetSchema>;

/**
 * `files.definition`: where the name at a position is defined. `via`: found
 * exactly by the project's TypeScript, or by searching the project for
 * definition patterns. Only targets inside the chat's folder are answered;
 * `outside` names the package or file when every one was outside it.
 */
export const FileDefinitionResultSchema = z.object({
  targets: z.array(FileDefinitionTargetSchema).max(FILE_DEFINITION_MAX),
  via: z.enum(['typescript', 'search']),
  outside: z.string().max(500).optional(),
});
export type FileDefinitionResult = z.infer<typeof FileDefinitionResultSchema>;
/** The largest file `files.blame` blames, in bytes; a bigger one is `too-large`. */
export const FILE_BLAME_MAX = 2 * 1024 * 1024;

/** A commit as blame shows it. `time`: when it was authored (ms). */
export const BlameCommitSchema = z.object({
  author: z.string(),
  authorMail: z.string(),
  time: z.number(),
  /** The message's first line. */
  summary: z.string(),
  /** The whole message (cut to a few thousand characters). */
  message: z.string(),
});
export type BlameCommit = z.infer<typeof BlameCommitSchema>;

/**
 * `files.blame`: who last changed each line of the file as it is on disk
 * (`version`: which version that was, so an answer about another is dropped).
 * `lines` has one entry per line; `commit` is a key of `commits`, or null for
 * a line that isn't committed yet. `noBlame`: why there is none (`lines`
 * empty): not in a git repo, a file git doesn't track (or a repo with no
 * commit yet), a binary file, or one past `FILE_BLAME_MAX`.
 */
export const FileBlameSchema = z.object({
  /** The version of the file this describes (as `files.read` gives it). */
  version: FileVersionSchema,
  lines: z.array(z.object({ commit: z.string().nullable() })),
  commits: z.record(z.string(), BlameCommitSchema),
  noBlame: z.enum(['not-repo', 'untracked', 'binary', 'too-large']).optional(),
});
export type FileBlame = z.infer<typeof FileBlameSchema>;

/** `files.changed`: a watched file changed on disk (`version` null: it was deleted). */
export const FileChangedEventSchema = z.object({
  sessionId: z.string(),
  path: FilePathSchema,
  version: FileVersionSchema.nullable(),
});
