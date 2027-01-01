import type { ChatTask } from '@threadgarden/protocol';
import { getContext, setContext } from 'svelte';
import type { Decision, RespondParams } from '#lib/state/chats.svelte.js';

/** Answering permission requests, questions and plan approvals from inside the list. */
export type RequestActions = {
  /** True while an original thread proposal can be answered on its machine. */
  readonly canApproveThreads?: boolean;
  respond: (p: RespondParams, answers?: Record<string, string>) => Promise<void>;
  /** How the user answered a request in this window, if they did. */
  decision: (requestId: string) => Decision | undefined;
  /**
   * What the user has chosen and typed in a request's card so far, kept
   * outside the card (`init` makes it the first time): a card shown again
   * goes on where they were.
   */
  draft: <T extends object>(requestId: string, init: () => T) => T;
};

/** Chat-level actions deep item renderers can trigger (absent outside a chat view). */
export type ChatActions = {
  coordinatorTaskId?: string | undefined;
  agentName?: string;
  /** Forks up to this user message (Codex: through its completed turn, including the reply). */
  fork?: (itemId: string) => void;
  /** Whether this user message can be forked; absent, every one can. */
  canFork?: (itemId: string) => boolean;
  /** Undefined where requests cannot be answered (read-only renderings). */
  requests?: RequestActions;
  /** Waiting requests are answered elsewhere (in the composer's place): the list shows a line. */
  requestsDocked?: boolean;
  /** The chat's task started by the tool call `toolUseId` (a subagent's), if it has one. */
  taskOf?: (toolUseId: string) => ChatTask | undefined;
  /** The subject of the agent's to-do task `taskId` (TaskCreate), while its list holds it. */
  taskSubject?: (taskId: string) => string | undefined;
  /** Opens the sign-in for the chat's machine; undefined where it can't sign in from here. */
  signIn?: () => void;
  /** The agent's text of the turn the footer `resultId` ends (`turnText`); absent, no copy button. */
  turnText?: (resultId: string) => string;
};

const KEY = Symbol('threadgarden.chat-actions');

export const setChatActions = (actions: ChatActions): void => {
  setContext(KEY, actions);
};

export const chatActions = (): ChatActions => getContext<ChatActions | undefined>(KEY) ?? {};
