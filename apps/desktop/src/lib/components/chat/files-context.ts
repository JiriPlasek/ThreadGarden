import type { BaselineSource } from '@threadgarden/protocol';
import { getContext, setContext } from 'svelte';
import { baseName, parentOf } from '#lib/files/paths.js';
import type { Api } from '#lib/state/api.js';

/** What a suggestion card or a path link opens in its chat. */
export type OpenTarget =
  | { kind: 'file'; path: string; line?: number; endLine?: number }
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

/**
 * Why `path` can't be opened from the chat, or null when it is a file there
 * (asked of its folder's listing: a link may name a file long gone).
 */
export const missingNote = async (
  api: Api | null,
  sessionId: string,
  path: string,
): Promise<string | null> => {
  if (!api) return `Can't reach the machine to open ${path}.`;
  const missing = `${path} isn't in this chat's folder.`;
  try {
    const listing = await api.request('files.list', { sessionId, path: parentOf(path) });
    const entry = listing.entries.find((e) => e.name === baseName(path));
    if (!entry) return missing;
    return entry.kind === 'folder' ? `${path} is a folder.` : null;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'NOT_FOUND' || code === 'NOT_A_FOLDER' || code === 'OUTSIDE_PROJECT')
      return missing;
    return `Couldn't open ${path}: ${err instanceof Error ? err.message : String(err)}`;
  }
};
