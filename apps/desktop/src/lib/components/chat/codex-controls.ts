import {
  CODEX_GOAL_OBJECTIVE_MAX,
  type ChatHeaderInfo,
  type CodexGoalAction,
  type CodexGoalResult,
} from '@threadgarden/protocol';
import { modelLabel } from '#lib/format/model.js';
import { elapsed, tokens } from './format';

export const codexStatus = (sessionId: string, cwd: string, header: ChatHeaderInfo): string => {
  const { runtimeVersion, model, effort, permissionMode, contextUsage, contextTokens } = header;
  const used = contextUsage?.used ?? contextTokens;
  return [
    [
      runtimeVersion ? `Codex ${runtimeVersion}` : 'Codex',
      model && modelLabel(model),
      effort && `${effort} effort`,
      permissionMode && `${permissionMode} permissions`,
    ]
      .filter(Boolean)
      .join(' · '),
    used !== undefined &&
      `${tokens(used)}${contextUsage ? ` of ${tokens(contextUsage.max)}` : ''} context tokens used`,
    cwd,
    sessionId,
  ]
    .filter(Boolean)
    .join('\n');
};

export const goalAction = (args: string): CodexGoalAction => {
  if (!args || args === 'edit' || args === 'status') return { action: 'get' };
  if (args === 'pause' || args === 'resume' || args === 'clear') return { action: args };
  if ([...args].length > CODEX_GOAL_OBJECTIVE_MAX)
    throw new Error(`A goal can have at most ${CODEX_GOAL_OBJECTIVE_MAX} characters.`);
  return { action: 'set', objective: args };
};

export const goalNotice = ({ goal, cleared }: CodexGoalResult): string => {
  if (cleared) return 'Codex goal cleared.';
  if (!goal) return 'No goal set. Use /goal followed by an objective to start work.';
  const usage = [
    tokens(goal.tokensUsed),
    goal.tokenBudget != null && `of ${tokens(goal.tokenBudget)}`,
    'tokens',
  ]
    .filter(Boolean)
    .join(' ');
  return `Goal ${goal.status} · ${usage} · ${elapsed(goal.timeUsedSeconds * 1000)}\n${goal.objective}`;
};
