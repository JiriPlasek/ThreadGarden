/**
 * Analytics by topic with the real small model, over made-up chats only: how
 * well it sorts them, and what that costs. Two calls on the user's own login.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '@anthropic-ai/claude-agent-sdk';
import { expect, it } from 'vitest';
import { SMALL_MODEL } from '../../src/chat/small-model.js';
import { parseTopics, topicPrompt, TOPIC_SYSTEM_PROMPT } from '../../src/chat/topics.js';
import { costOf } from '../../src/history/prices.js';
import { findInstalledClaude } from '../../src/sdk/claude-path.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';

/** The topics that fit, the chat's name, the first message and the start of the reply. */
const CHATS: [string[], string, string, string][] = [
  [
    ['feature'],
    'CSV export for invoices',
    'Add an export button to the invoices page that downloads the filtered rows as CSV. Dates should be ISO and amounts without the currency sign.',
    "I'll look at how the invoices page filters its rows first, then add the export.",
  ],
  [
    ['bug'],
    'Login loop on Safari',
    'On Safari the login redirects back to the login page forever. Chrome is fine. It started last week after the cookie change I think.',
    'This sounds like a SameSite cookie problem. Let me check how the session cookie is set.',
  ],
  [
    ['design'],
    'Sidebar spacing',
    'The sidebar looks cramped. Give the rows more air, align the icons with the headings and make the active row less loud in dark mode.',
    'Let me look at the current row styles and take a screenshot in both themes.',
  ],
  [
    ['refactor'],
    'Split the order service',
    'orders.ts is 2,400 lines. Split it into modules without changing behaviour, and keep the public exports as they are.',
    "I'll map out what depends on what before moving anything.",
  ],
  [
    ['tests'],
    'Flaky checkout test',
    'checkout.spec.ts fails about one time in ten on the Windows runner. Find out why and make it stable, no sleeps please.',
    'Let me pull the last failing run and compare the traces.',
  ],
  [
    ['review'],
    'Review PR 48',
    'Review pull request 48 and tell me if it is safe to merge. Look hard at the migration.',
    "I'll read the diff and the migration first.",
  ],
  [
    ['release'],
    'Release 2.4.0',
    'Cut release 2.4.0: bump the versions, write the changelog from the merged PRs, tag it and watch the build.',
    "I'll list what was merged since 2.3.1.",
  ],
  [
    ['docs'],
    'README for the CLI',
    'Write a README for the CLI: install, the three main commands with examples, and a short troubleshooting section.',
    "I'll check the commands' help output so the examples are right.",
  ],
  [
    ['research'],
    'How does WAL mode work',
    'Can you explain how SQLite WAL mode works and when a checkpoint blocks writers? No code changes, I just want to understand it.',
    'In WAL mode, writers append to a separate log file instead of changing the database.',
  ],
  [
    ['planning'],
    'Plan for offline mode',
    'I want the app to work offline. Let us write a spec first: what syncs, what happens on conflicts, what we leave out of the first version.',
    'Good. Let me ask a few questions before I draft the spec.',
  ],
  [
    ['setup'],
    'New laptop setup',
    'Set up this laptop for the project: node 22, pnpm, docker, and the git config from my dotfiles repo.',
    "I'll check what is installed already.",
  ],
  [['other', 'research'], 'hi', 'hi', 'Hello! What would you like to work on?'],
  [
    ['bug'],
    'Totals are off by one cent',
    'Some invoices show a total that is one cent off from the sum of the lines. Customer complained. Find the rounding error.',
    'Let me look at where the line totals are rounded.',
  ],
  [
    ['feature'],
    'Dark mode toggle in settings',
    'Users ask for a dark mode. Add a setting with light, dark and system, and remember it per account.',
    "I'll see how the settings are stored and whether the colours are variables already.",
  ],
  [
    ['tests'],
    'Coverage for the parser',
    'Write unit tests for parser.ts. The error paths have none at all. Use the fixtures we have.',
    "I'll start with what the fixtures cover.",
  ],
  [
    ['setup'],
    'Docker will not start',
    'Docker Desktop hangs at starting on my machine since the update. Help me get it running again.',
    'Let us look at the logs first. Which version are you on?',
  ],
  [
    ['research'],
    'Compare queue libraries',
    'Compare BullMQ, pg-boss and Temporal for our background jobs. We have about 50k jobs a day and only Postgres. Which would you pick and why?',
    'Let me compare them on operations, features and cost for your size.',
  ],
  [
    ['refactor'],
    'Speed up the product list query',
    'The product list takes 3 seconds with 100k products. Make it fast, results must stay the same.',
    'I will look at the query plan.',
  ],
  [
    ['docs'],
    'Translate the emails to Czech',
    'Translate the five notification e-mails to Czech. Keep the placeholders, friendly but not chatty.',
    'Here is the first one for you to check the tone.',
  ],
  [
    ['release'],
    'Deploy to production',
    'Deploy main to production and keep an eye on the error rate for ten minutes. Roll back if it goes above 1 percent.',
    'Checking what is on production now and what main adds.',
  ],
];

const locate = async (): Promise<string> => {
  const found = await findInstalledClaude(null);
  if (!('path' in found)) throw new Error(found.detail);
  return found.path;
};

it('sorts made-up chats, and says what 100 of them cost', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tg-topics-'));
  const used: { model: string; counts: Parameters<typeof costOf>[1] }[] = [];
  /** The SDK's query, noting what each call used. */
  const query = ((o: Parameters<typeof sdk.query>[0]) => {
    const q = sdk.query(o);
    const read = async function* () {
      for await (const m of q) {
        if (m.type === 'result')
          for (const [model, u] of Object.entries(m.modelUsage))
            used.push({
              model,
              counts: {
                input: u.inputTokens,
                output: u.outputTokens,
                cacheRead: u.cacheReadInputTokens,
                cacheCreation: u.cacheCreationInputTokens,
                cacheCreation1h: m.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
              },
            });
        yield m;
      }
    };
    return { [Symbol.asyncIterator]: read, close: () => q.close() };
  }) as unknown as typeof sdk.query;
  const adapter = new RealAdapter({ ...sdk, query });
  const claudePath = await locate();
  const ask = async (chats: typeof CHATS, pad: boolean): Promise<(string | undefined)[]> => {
    // Padded: every message as long as a call ever sends.
    const filler = pad ? ` ${'Some more words about the same thing. '.repeat(30)}` : '';
    const started = performance.now();
    const before = used.length;
    const raw = await adapter.oneShot({
      prompt: topicPrompt(
        chats.map(([, name, user, reply]) => ({
          name,
          messages: [
            { id: 'u', role: 'user' as const, text: user + filler },
            { id: 'a', role: 'assistant' as const, text: reply + filler },
            ...(pad
              ? [
                  { id: 'u2', role: 'user' as const, text: `Yes, go on.${filler}` },
                  { id: 'a2', role: 'assistant' as const, text: `Done so far.${filler}` },
                ]
              : []),
          ],
        })),
      ),
      systemPrompt: TOPIC_SYSTEM_PROMPT,
      model: SMALL_MODEL,
      cwd,
      env: process.env,
      claudePath,
      signal: new AbortController().signal,
      sessionId: crypto.randomUUID(),
    });
    const ms = performance.now() - started;
    const calls = used.slice(before);
    const usd = calls.reduce((n, c) => n + (costOf(c.model, c.counts) ?? NaN), 0);
    console.info(
      `${pad ? 'longest' : 'short'} chats: ${JSON.stringify(calls)} in ${ms.toFixed(0)} ms; ` +
        `100 chats: $${((usd / CHATS.length) * 100).toFixed(4)}`,
    );
    const topics = parseTopics(raw, CHATS.length);
    if (!topics) throw new Error(`unreadable answer: ${raw}`);
    return topics;
  };
  try {
    for (const pad of [false, true]) {
      // In another order each time: chats an earlier run sent would come cheap from the cache.
      const chats = [...CHATS].sort(() => Math.random() - 0.5);
      const topics = await ask(chats, pad);
      const wrong = chats.flatMap(([fits, name], i) =>
        fits.includes(topics[i] ?? '') ? [] : [`${name}: ${topics[i]}`],
      );
      console.info(`not as expected: ${wrong.join('; ') || 'none'}`);
      expect(used.length).toBeGreaterThan(0);
      expect(topics).not.toContain(undefined);
      expect(wrong.length).toBeLessThanOrEqual(3);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
