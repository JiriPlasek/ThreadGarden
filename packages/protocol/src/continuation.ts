import { z } from 'zod';

/**
 * Advertised in `hello` by a service that can continue a chat with the other
 * agent (`chat.continue`, protocol 16); added at runtime, like `shell`.
 */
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
