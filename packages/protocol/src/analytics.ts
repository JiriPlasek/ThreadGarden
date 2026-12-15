import { z } from 'zod';

/**
 * v1.3 analytics (design §4): usage statistics the service aggregates from
 * its own per-session statistics, which the indexer extracts while it reads
 * each history through the SDK. Days are local calendar days of the machine
 * the service runs on, as `YYYY-MM-DD`.
 */
export const AnalyticsRangeSchema = z.enum(['7d', '30d', '90d', 'all']);
export type AnalyticsRange = z.infer<typeof AnalyticsRangeSchema>;

const count = z.number().int().nonnegative();
/** US dollars, estimated at API list prices (the service's price table). */
const usd = z.number().nonnegative();

/** Why no chat is being sorted into a topic now. */
export const TopicsPausedSchema = z.object({
  /**
   * - `noClaude`: Claude Code can't run on this machine;
   * - `signedOut`: Claude isn't signed in;
   * - `settings`: the user's Claude settings set how requests go, which the
   *   sorting would not follow (`detail` says which file and setting);
   * - `limit`: a usage limit is reached;
   * - `failed`: the last call failed. A newer service's reason reads as this.
   */
  reason: z.enum(['noClaude', 'signedOut', 'settings', 'limit', 'failed']).catch('failed'),
  /** When it goes on by itself, when known (epoch ms). */
  until: z.number().optional(),
  detail: z.string().optional(),
});
export type TopicsPaused = z.infer<typeof TopicsPausedSchema>;

/**
 * Analytics by topic: a small model sorts each chat into one of a fixed set of
 * topics (the kind of work), once the user turned that on for this machine.
 */
export const AnalyticsTopicsSchema = z.object({
  /** Turned on with `analytics.setTopics`; off, nothing is sent and `rows` is empty. */
  enabled: z.boolean(),
  /** A call runs or comes next. */
  working: z.boolean(),
  /** The machine's chats sorted so far, of those that can be sorted now (whatever the filters). */
  sorted: count,
  total: count,
  paused: TopicsPausedSchema.optional(),
  /**
   * The range and project's chats by topic, dearest first, then (`topic` null)
   * the chats without one. Their sums are `kpis`' chats, tokens and cost.
   */
  rows: z.array(
    z.object({
      /** The topic's key; null for the chats without a topic. */
      topic: z.string().nullable(),
      /** Its name; empty for the chats without a topic. */
      name: z.string(),
      chats: count,
      tokens: count,
      /** Null when none of its models has a price. */
      costUsd: usd.nullable(),
    }),
  ),
  /** Of the chats without a topic: the ones still to be sorted, and the Codex ones (never sorted). */
  waiting: count,
  codex: count,
});
export type AnalyticsTopics = z.infer<typeof AnalyticsTopicsSchema>;

const runtime = z.enum(['claude', 'codex']);
const usage = {
  messages: count,
  tokens: count,
  outputTokens: count,
  /** Estimated list price for the priced models, null without any priced tokens. */
  costUsd: usd.nullable(),
};
const calls = z.object({ name: z.string(), calls: count });
const agent = z.object({ type: z.string(), calls: count });
const word = z.object({ word: z.string(), chats: count });
export const AnalyticsChatSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  runtime,
  ...usage,
  userMessages: count,
  assistantMessages: count,
  activeDays: count,
  /** Last main conversation activity (epoch ms), if in the range. */
  lastAt: z.number().nullable(),
  toolCalls: count,
  /** Most-used tool in the range. Counts alone cannot prove that a tool is looping. */
  topTool: calls.optional(),
});
export type AnalyticsChat = z.infer<typeof AnalyticsChatSchema>;
export const AnalyticsRuntimeSchema = z.object({ runtime, chats: count, ...usage });
export type AnalyticsRuntime = z.infer<typeof AnalyticsRuntimeSchema>;
export const AnalyticsProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  chats: count,
  ...usage,
});
export type AnalyticsProject = z.infer<typeof AnalyticsProjectSchema>;

/** Unfolded data for combining machines. Only sent when requested by a newer client. */
export const AnalyticsDetailsSchema = z.object({
  /** Actual local calendar days with messages, even when the charts use weeks. */
  activeDays: z.array(z.string()),
  /** Includes all usage, even when the per-chat list is truncated. */
  runtimes: z.array(AnalyticsRuntimeSchema),
  /** Sessions with messages or tokens. Only those with messages count toward chat KPIs. */
  chats: z.array(AnalyticsChatSchema),
  chatsTruncated: z.boolean(),
  projects: z.array(AnalyticsProjectSchema),
  tools: z.array(calls),
  agents: z.array(agent),
  /** Raw document frequencies before filtering common and rare title words. */
  topics: z.array(word),
  titles: count,
  /** Sparse daily series for individual models, before folding the local top four. */
  modelDays: z.array(
    z.object({ day: z.string(), model: z.string(), output: count, costUsd: usd.nullable() }),
  ),
  modelDaysTruncated: z.boolean().optional(),
  /** At least one rollup hit a response limit, independent of chatsTruncated. */
  truncated: z.boolean(),
});
export type AnalyticsDetails = z.infer<typeof AnalyticsDetailsSchema>;

export const AnalyticsSchema = z.object({
  range: AnalyticsRangeSchema,
  projectId: z.string().optional(),
  /** First and last day of the range (inclusive). */
  from: z.string(),
  to: z.string(),
  /**
   * The series' bucket size: `day`, or `week` when "all time" spans more than
   * 120 days (each bucket then starts on a Monday; `day` names that Monday).
   */
  bucket: z.enum(['day', 'week']),
  kpis: z.object({
    /** Chats with at least one message in the range. */
    chats: count,
    /** User and assistant messages in the range (main conversation only). */
    messages: count,
    /** Subagents' replies included, as in every token count and cost here. */
    outputTokens: count,
    /**
     * Every kind of token: input, output, cache read and cache write. This and
     * the cost fields below are absent from a service older than 0.11.0 (the
     * app can update before its service restarts).
     */
    tokens: count.optional(),
    /** A rough cost at API list prices, over the models that have a price. */
    estimatedCostUsd: usd.optional(),
    /** Models with tokens in the range and no price, left out of every cost (sorted). */
    unpricedModels: z.array(z.string()).optional(),
    /** Days with at least one message. */
    activeDays: count,
    busiestProject: z
      .object({ projectId: z.string(), name: z.string(), messages: count })
      .nullable(),
  }),
  /** One entry per bucket from `from` to `to`, zeros included. */
  activity: z.array(z.object({ day: z.string(), messages: count, chatsStarted: count })),
  /**
   * Output tokens per bucket and model. `models` names the series (the four
   * busiest models, then `Other` when more exist); every `values` row lines up with it.
   */
  tokens: z.object({
    models: z.array(z.string()),
    days: z.array(
      z.object({
        day: z.string(),
        values: z.array(count),
      }),
    ),
    /**
     * Estimated cost per bucket, `values` lined up with `models`; null for a
     * model without a price (`Other`: when none of its models has one).
     */
    costDays: z
      .array(
        z.object({
          day: z.string(),
          values: z.array(usd.nullable()),
        }),
      )
      .optional(),
    /** Totals per model in the range, all token kinds (for the table view). */
    totals: z.array(
      z.object({
        model: z.string(),
        input: count,
        output: count,
        cacheRead: count,
        cacheCreation: count,
        /** Null when the model has no price. */
        costUsd: usd.nullable().optional(),
      }),
    ),
  }),
  /** Busiest projects by messages, at most 10. */
  projects: z.array(
    z.object({ projectId: z.string(), name: z.string(), messages: count, chats: count }),
  ),
  /** Tool calls by tool name, at most 10. */
  tools: z.array(calls),
  /** Agent (Task) tool calls by subagent type, at most 10. */
  agents: z.array(agent),
  /** Messages per weekday (0 = Monday … 6 = Sunday) and hour (0–23): 7 rows of 24. */
  heatmap: z.array(z.array(count)),
  /** Most frequent meaningful words of the titles of the chats in the range (≤ 20). */
  topics: z.array(word),
  /** Cost, tokens and chats by topic; absent from a service that can't sort chats. */
  byTopic: AnalyticsTopicsSchema.optional(),
  /** Indexed chats whose statistics are still being gathered (the background backfill). */
  pending: count,
  /** Optional for older services and the lightweight default query. */
  details: AnalyticsDetailsSchema.optional(),
});
export type Analytics = z.infer<typeof AnalyticsSchema>;
