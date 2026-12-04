import { messagePreview, type ChatStatus, type ChatSummary } from '@threadgarden/protocol';

/**
 * A chat's status as shown while its machine is away (ruling R10): nothing
 * runs there, so working (or unknown) shows as idle; what waits on the user
 * stays as it is. `away` false: the status as it is.
 */
export const shownStatus = (status: ChatStatus, away: boolean): ChatStatus =>
  away && (status === 'working' || status === 'unknown') ? 'idle' : status;

/** The source's own status text for an external session (shown when Threadgarden does not know it). */
export const rawStatus = (
  s: Pick<ChatSummary, 'external'> | null | undefined,
): string | undefined => s?.external?.state ?? s?.external?.status ?? undefined;

/** One line under the title: what the chat waits for, else its preview (spec §6.1). */
export const previewLine = (s: Pick<ChatSummary, 'status' | 'waitingFor' | 'preview'>): string =>
  messagePreview((s.status === 'needsYou' && s.waitingFor) || s.preview || '');

/** Last path segment, for chats whose project is not in the project list. */
export const baseName = (path: string): string =>
  path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Describes an external session for its glyph's tooltip. */
export const externalLabel = (s: Pick<ChatSummary, 'external'>): string =>
  s.external ? `Running outside Threadgarden (${s.external.kind})` : '';

/**
 * The token count's tooltip, in plain words. The count includes cache reads,
 * which count again on every turn, so it says so rather than look like what
 * was typed and read; and it is the indexed history's, so it moves after a
 * turn, not during one.
 */
export const volumeTitle = (tokens: number): string =>
  `${tokens.toLocaleString('en-US')} tokens processed, including cache reads. Updated after each turn.`;

/** DOM id of a chat's tab, from its chat key (the chat panel is labelled by it). */
export const tabId = (key: string): string => `tab-${key}`;

/** DOM id of the panel a chat tab shows: the one chat pane, or its own pane side by side. */
export const panelId = (key: string, split: { keys: readonly string[]; focused: string } | null) =>
  split ? `chat-panel-${split.keys.includes(key) ? key : split.focused}` : 'chat-panel';

/** DOM id of the Analytics tab (v1.3); no chat key has this form (keys contain a `/`). */
export const ANALYTICS_TAB_ID = 'tab-threadgarden-analytics';
