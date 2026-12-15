import {
  CodexGoalSchema,
  type CodexGoalAction,
  type CodexGoalResult,
} from '@threadgarden/protocol';
import { CodexRpcError, type CodexConnection } from './codex-client.js';
import { rec } from './codex-events.js';

/** Only called for an explicit goal control. Never retry a mutation or send it as a prompt. */
export const requestCodexGoal = async (
  client: CodexConnection,
  threadId: string,
  action: CodexGoalAction,
): Promise<CodexGoalResult> => {
  try {
    if (action.action === 'clear') {
      const { cleared } = await client.request('thread/goal/clear', { threadId, origin: 'user' });
      if (typeof cleared !== 'boolean') throw new Error('Codex did not confirm clearing the goal.');
      return { goal: null, cleared };
    }

    const { goal } =
      action.action === 'get'
        ? await client.request('thread/goal/get', { threadId })
        : await client.request('thread/goal/set', {
            threadId,
            origin: 'user',
            status: action.action === 'pause' ? 'paused' : 'active',
            ...(action.action === 'set' ? { objective: action.objective } : {}),
          });
    if (goal == null && action.action === 'get') return { goal: null };
    const parsed = CodexGoalSchema.safeParse(goal);
    if (!parsed.success || rec(goal).threadId !== threadId)
      throw new Error('Codex returned an invalid goal for this chat.');
    return { goal: parsed.data };
  } catch (error) {
    if (error instanceof CodexRpcError && error.code === -32601)
      throw new Error('This Codex CLI does not support goals. Update Codex and reopen the chat.', {
        cause: error,
      });
    throw error;
  }
};
