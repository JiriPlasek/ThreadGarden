import type { BaselineSource } from '@threadgarden/protocol';
import { getContext, setContext } from 'svelte';
import { baseName, parentOf } from '#lib/files/paths.js';
import type { Api } from '#lib/state/api.js';

/** What a suggestion card or a path link opens in its chat. */
export type OpenTarget =
  | { kind: 'file'; path: string; line?: number; endLine?: number; fallback?: string }
  | { kind: 'diff'; path: string; source: BaselineSource };

/**
 * The chat's files, for what renders inside its messages (Claude in
 * Threadgarden). Absent outside a chat view, and not `available` where the
 * chat has no files here (a machine without them, an away copy): then nothing
 * is a link and a suggestion card opens nothing.
 */
export type ChatFiles = {
  /** Whether its files can be opened now (a machine with files, not away). */
  readonly available: boolean;
  /** The chat's folder: absolute paths in its text are taken inside it. */
  readonly cwd: string;
  /** Opens a file (at its lines) or a diff in the chat; resolves to a note when it can't. */
  open: (target: OpenTarget) => Promise<string | null>;
};

const KEY = Symbol('threadgarden.chat-files');

export const setChatFiles = (files: ChatFiles | undefined): void => {
  setContext(KEY, files);
};

export const chatFiles = (): ChatFiles | undefined => getContext<ChatFiles | undefined>(KEY);

/** Where a path from the chat leads: the file itself, files it may mean, or why neither. */
export type Located = { open: string } | { pick: string[]; more?: number } | { note: string };

/**
 * Where `path` from the chat leads (asked of its folder's listing: a link
 * may name a file long gone), or else `fallback` (the same path as written,
 * taken from the chat's folder rather than a process's). A path that isn't
 * there may be named from a subfolder (`components/X.tsx` after naming
 * `libs/pay/`): with `resolve` (the machine has `files-resolve`) the files it
 * ends with are looked up, one to open or several to pick from (`more`: how
 * many past those). Without it, the path is just not found.
 */
export const locate = async (
  api: Api | null,
  sessionId: string,
  path: string,
  resolve: boolean,
  fallback?: string,
): Promise<Located> => {
  if (!api) return { note: `Can't reach the machine to open ${path}.` };
  const outside = { note: `${path} isn't in this chat's folder.` };
  const missing = { note: `Can't find ${path} in this chat's folder.` };
  const failed = (err: unknown): Located => ({
    note: `Couldn't open ${path}: ${err instanceof Error ? err.message : String(err)}`,
  });
  const tries = fallback === undefined || fallback === path ? [path] : [path, fallback];
  for (const p of tries) {
    try {
      const listing = await api.request('files.list', { sessionId, path: parentOf(p) });
      const entry = listing.entries.find((e) => e.name === baseName(p));
      if (entry) return entry.kind === 'folder' ? { note: `${p} is a folder.` } : { open: p };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'OUTSIDE_PROJECT') return outside;
      if (code !== 'NOT_FOUND' && code !== 'NOT_A_FOLDER') return failed(err);
    }
  }
  if (!resolve) return missing;
  // The files ending the way it was written.
  const written = tries.at(-1)!;
  try {
    const { matches, more } = await api.request('files.resolve', { sessionId, path: written });
    if (matches.length === 1 && !more) return { open: matches[0]! };
    if (matches.length > 0) return more ? { pick: matches, more } : { pick: matches };
    return missing;
  } catch (err) {
    if ((err as { code?: string }).code === 'OUTSIDE_PROJECT') return outside;
    return failed(err);
  }
};
