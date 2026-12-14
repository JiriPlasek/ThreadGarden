import { z } from 'zod';
import { UsageAccountSchema } from './usage.js';

export const CODEX_LOGIN_CAPABILITY = 'codex-login';
export const CODEX_LOGIN_LIFETIME_MS = 15 * 60_000;
export const CODEX_LOGIN_ERRORS = {
  busy: 'LOGIN_BUSY',
  missing: 'CODEX_MISSING',
  failed: 'LOGIN_FAILED',
  forbidden: 'FORBIDDEN',
} as const;
export const CodexAccountSchema = z.object({
  account: UsageAccountSchema.nullable(),
  signingIn: z.boolean(),
});
export const CodexChallengeSchema = z.object({
  attempt: z.string().uuid(),
  url: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          url.protocol === 'https:' &&
          url.origin === 'https://auth.openai.com' &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    }),
  code: z.string().optional(),
});
export type CodexChallenge = z.infer<typeof CodexChallengeSchema>;
export type CodexAccount = z.infer<typeof CodexAccountSchema>;
