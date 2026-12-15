import { z } from 'zod';

/** Optional on a service with live Codex thread goal controls. */
export const CODEX_GOAL_CAPABILITY = 'codex-goal';
export const CODEX_GOAL_OBJECTIVE_MAX = 4000;

const control = z.strictObject({ action: z.enum(['get', 'pause', 'resume', 'clear']) });
const set = z.strictObject({
  action: z.literal('set'),
  // Codex counts Unicode characters, including an astral character as one.
  objective: z
    .string()
    .trim()
    .min(1)
    .refine(
      (s) => s.length <= 2 * CODEX_GOAL_OBJECTIVE_MAX && [...s].length <= CODEX_GOAL_OBJECTIVE_MAX,
      `A Codex goal can have at most ${CODEX_GOAL_OBJECTIVE_MAX} characters.`,
    ),
});
export type CodexGoalAction = z.infer<typeof control> | z.infer<typeof set>;
const session = { sessionId: z.string().min(1) };
export const CodexGoalParamsSchema = z.discriminatedUnion('action', [
  control.extend(session),
  set.extend(session),
]);

/** The native goal, without the provider's thread id or timestamps. */
export const CodexGoalSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
  tokenBudget: z.number().int().nonnegative().nullish(),
});
export type CodexGoal = z.infer<typeof CodexGoalSchema>;
export const CodexGoalResultSchema = z.object({
  goal: CodexGoalSchema.nullable(),
  cleared: z.boolean().optional(),
});
export type CodexGoalResult = z.infer<typeof CodexGoalResultSchema>;
