import { z } from 'zod';

/**
 * Advertised in `hello` by a service that can continue a chat with the other
 * agent (`chat.continue`, protocol 16); added at runtime, like `shell`.
 */
export const TEAM_CHOICES_CAPABILITY = 'agent-team-choices';
export const SMART_TEAM_CAPABILITY = 'agent-team-split';
export const TEAM_GOAL_CAPABILITY = 'agent-team-goal';
/** The service starts a new Claude + Codex team in one call (`chat.createTeam`). */
export const TEAM_CREATE_CAPABILITY = 'agent-team-create';
/** A shared goal's turn budget (both agents' turns) when the request names none. */
export const DEFAULT_GOAL_TURNS = 20;
/**
 * The most characters after a team status line's keyword: the final
 * `@Claude …`/`@Codex …` handoff line and a goal's `@progress …` report.
 */
export const TEAM_HANDOFF_MAX = 4000;
export const AGENT_TEAM_CAPABILITY = 'agent-team';
export const AGENT_SWITCH_CAPABILITY = 'agent-switch';
export const CONTINUATION_CAPABILITY = 'continuation';

export const CONTINUATION_ERRORS = {
  /** The source has background tasks or a `/loop` wake-up that ending it would drop. */
  busy: 'TASKS_RUNNING',
  /** The source has no readable conversation to hand over. */
  noHistory: 'NO_HISTORY',
  /** The target agent is installed but not signed in on this machine. */
  signedOut: 'SIGNED_OUT',
  /** The chat switched agents and this session is the hidden one; work goes to the active one. */
  inactive: 'INACTIVE_AGENT',
} as const;

/**
 * The chats a chat continued from and in (`chat.continue`), on its own machine.
 * Only chats that exist there are listed.
 */
export const ContinuationLinksSchema = z.object({
  from: z.string().optional(),
  to: z.array(z.string()),
});
export type ContinuationLinks = z.infer<typeof ContinuationLinksSchema>;

// Whitespace, not only newlines: the Claude SDK stores a session's first prompt with
// every newline turned into a space (and cut at 200 characters).
export const hasTeamHeader = (text: string): boolean =>
  /^\[Threadgarden team \u00B7 (Claude|Codex) \u00B7 round [1-9]\d*\](?:\s|$)/.test(text);

export const withoutTeamInstructions = (text: string): string => {
  if (!hasTeamHeader(text)) return text;
  const end = /(?:\r?\n| )\[\/Threadgarden team\](?:\r?\n| |$)/.exec(text);
  if (!end) return text;
  const handoff = /(?:\r?\n| )Threadgarden handoff$/.test(text.slice(0, end.index));
  return (handoff ? '[Threadgarden] ' : '') + text.slice(end.index + end[0].length);
};
