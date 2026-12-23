import { z } from 'zod';

// ── v1.3 B: usage limits and scheduled sends ─────────────────────────────────

/**
 * While the service reads a window's use (every few minutes while a chat
 * runs), it records a reading at least this often, changed or not
 * (`UsageWindow.history`): readings further apart were not watched in between.
 */
export const USAGE_HISTORY_HEARTBEAT_MS = 3_600_000;

/**
 * Use going down by this much (whole percent) within a window means it was reset
 * before its time (a reset the user asked for, or Anthropic gave). Less is one
 * use rounded apart, by the event and the usage reading or by two machines.
 */
export const USAGE_RESET_DROP = 3;

/** How much of a window was used at one moment (epoch ms, whole percent). */
export const UsageSampleSchema = z.object({ at: z.number(), utilization: z.number() });
export type UsageSample = z.infer<typeof UsageSampleSchema>;

/**
 * One plan usage window as Threadgarden last saw it, account-wide. `key` is the SDK's
 * window name (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`,
 * `seven_day_oauth_apps`, `seven_day_overage_included`, `overage`,
 * `extra_usage`, or `model:<label>` for a per-model weekly window); keys this
 * UI does not know are shown by their name.
 */
export const UsageWindowSchema = z.object({
  key: z.string(),
  /** Display name the server gave a per-model window (e.g. "Fable"). */
  label: z.string().optional(),
  /** From `rate_limit_event`; absent when only the usage reading is known. Unknown values read as absent. */
  status: z.enum(['allowed', 'allowed_warning', 'rejected']).optional().catch(undefined),
  /** Percentage of the window used, 0–100. */
  utilization: z.number().optional(),
  /** When the window resets (epoch ms). */
  resetsAt: z.number().optional(),
  /** When Threadgarden observed this (epoch ms). */
  observedAt: z.number(),
  /** Where it came from: a session's `rate_limit_event`, or the SDK's usage reading. */
  source: z.enum(['event', 'usage']).catch('event'),
  /** Extra usage (credits) of the account, when the usage reading reports it. */
  credits: z
    .object({
      used: z.number().optional(),
      limit: z.number().optional(),
      currency: z.string().optional(),
      enabled: z.boolean().optional(),
    })
    .optional(),
  /**
   * How its use went during this window, oldest first: the weekly window's
   * readings, kept by the service for the Usage dialog's graph. Absent for
   * other windows and from older services; a malformed list reads as absent.
   */
  history: z.array(UsageSampleSchema).optional().catch(undefined),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** A chat whose last turn a usage limit refused, until a later turn goes through. */
export const RefusedChatSchema = z.object({
  sessionId: z.string(),
  /** When the refusal was seen (epoch ms). */
  at: z.number(),
  /** When the limit resets, when known (epoch ms). */
  resetsAt: z.number().optional(),
  /**
   * The chat won't continue by itself at the reset, but would if asked
   * (`scheduled.create` with `auto`): its automatic message was cancelled.
   * Absent otherwise, and from services without `AUTO_RESUME_CAPABILITY`.
   */
  canResume: z.boolean().optional(),
});
export type RefusedChat = z.infer<typeof RefusedChatSchema>;

/** The account a usage reading belongs to, as the service last saw it sign in. */
export const UsageAccountSchema = z.object({
  runtime: z.enum(['claude', 'codex']).optional(),
  email: z.string().optional(),
  /** claude.ai plan (`pro`, `max`, …) when known. */
  plan: z.string().optional(),
  /** Unknown kinds from a newer service read as `login`. */
  kind: z.enum(['login', 'apiKey', 'provider']).catch('login'),
  /** The provider (`bedrock`, `vertex`, …) when `kind` is `provider`. */
  provider: z.string().optional(),
});
export type UsageAccount = z.infer<typeof UsageAccountSchema>;

const UsageProviderStateSchema = z.object({
  windows: z.array(UsageWindowSchema).default([]),
  /** claude.ai plan (`pro`, `max`, …) when the usage reading reported one. */
  subscriptionType: z.string().optional(),
  /** False: plan limits do not apply (API key, Bedrock, Vertex). Absent: not known. */
  rateLimitsAvailable: z.boolean().optional(),
  refused: z.array(RefusedChatSchema).default([]),
  /** Whose usage this is. Absent when not known (an older service). */
  account: UsageAccountSchema.optional(),
});
export const UsageStateSchema = UsageProviderStateSchema.extend({
  providers: z.record(z.string(), UsageProviderStateSchema).optional(),
});
export type UsageState = z.infer<typeof UsageStateSchema>;

export const usageEmpty: UsageState = UsageStateSchema.parse({});

/** Margin after a limit reset before a send "when the limit resets" goes out. */
export const LIMIT_RESET_MARGIN_MS = 30_000;

/**
 * Advertised in `hello` by a service that continues a chat by itself once the
 * usage limit that cut it off resets (the `autoResume` setting). The app shows
 * the setting only where it is.
 */
export const AUTO_RESUME_CAPABILITY = 'auto-resume';
/** The message such a chat is sent; it shows in the chat like any other. */
export const AUTO_RESUME_TEXT = 'Continue from where you left off.';
/** How many chats continued that way work at the same time, per account. */
export const AUTO_RESUME_AT_ONCE = 3;

/**
 * A message the service sends to a chat later. Lists never carry the image
 * data (`scheduled.get` does), only how many images there are.
 */
export const ScheduledSendSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  text: z.string(),
  imageCount: z.number().int().nonnegative(),
  /** When it goes out (epoch ms). */
  sendAt: z.number(),
  createdAt: z.number(),
  /**
   * `pending` waits for its time; `sending` went out and its turn has not
   * ended yet; `failed` could not be sent (or the limit refused it again) and
   * waits for the user (Send now or Cancel).
   */
  state: z.enum(['pending', 'sending', 'failed']),
  /** Scheduled for when the usage limit resets. */
  afterLimitReset: z.boolean(),
  /** Already moved once to a later reset because the limit still refused it. */
  rescheduled: z.boolean(),
  /** Why it failed. */
  error: z.string().optional(),
  /** It was due while the service was not running. */
  late: z.boolean().optional(),
  /**
   * The service scheduled it itself, to continue a chat a usage limit cut off.
   * An app that doesn't know this shows it as any scheduled message.
   */
  auto: z.boolean().optional(),
  /** An automatic one that is due, held back while `AUTO_RESUME_AT_ONCE` others work. */
  waiting: z.boolean().optional(),
});
export type ScheduledSend = z.infer<typeof ScheduledSendSchema>;
