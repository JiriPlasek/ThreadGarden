import { z } from 'zod';

/**
 * Advertised in `hello` by a service that suggests chat names on request
 * (`chat.regenerateTitle`, protocol 15). The desktop shows the Rename dialog's
 * wand and the header's Regenerate name only where it is, so an older machine
 * never gets a method it doesn't know.
 */
export const TITLE_SUGGEST_CAPABILITY = 'title-suggest';

export const TITLE_ERRORS = {
  /** The model gave no usable name, timed out or failed; the saved name is kept. */
  failed: 'TITLE_GENERATION_FAILED',
  /** Asked again too soon (a few seconds per chat, a few dozen a minute in all): no call was made. */
  tooSoon: 'TITLE_TOO_SOON',
} as const;

export const RegenerateTitleResultSchema = z.object({
  /** The suggestion, or the name now saved (`apply`); the current name when nothing new came. */
  title: z.string(),
  /** The suggestion differs from the current name (or, applied, the name changed). */
  changed: z.boolean(),
});
export type RegenerateTitleResult = z.infer<typeof RegenerateTitleResultSchema>;
