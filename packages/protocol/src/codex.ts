/** Advertised by a service that forks Codex chats (`chat.fork` on a `codex-` chat). */
export const CODEX_FORK_CAPABILITY = 'codex-fork';

/** A new Codex chat has no session id for command discovery until its first message. */
export const CODEX_REVIEW_CAPABILITY = 'codex-review';
export const CODEX_REVIEW_COMMAND = {
  name: 'review',
  description: 'Review uncommitted changes or specify a target',
  argumentHint: '[instructions | --base <branch> | --commit <sha>]',
} as const;
export const CODEX_COMPACT_COMMAND = {
  name: 'compact',
  description: 'Compact the conversation context',
  argumentHint: '',
} as const;
