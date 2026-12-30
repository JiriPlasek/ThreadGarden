/**
 * Coordinator threads with the installed `claude` and `codex` and the user's own
 * logins: a Claude and then a Codex coordinator split a small fix between a
 * Claude and a Codex thread. The test answers the plan card in the owner's
 * place; nothing else may ask.
 *
 * Everything runs in a temp repository with a temp data dir and Codex home, on
 * small models. Claude Code keeps the transcripts under the user's config dir.
 * Observations are printed with a `[threadgarden-real]` prefix for the docs.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ChatItem, ChatThread, ThreadPlan, ThreadProposal } from '@threadgarden/protocol';
import { startService, type ServiceHandle } from '../../src/main.js';
import { findInstalledClaude } from '../../src/sdk/claude-path.js';
import { CodexAdapter } from '../../src/sdk/codex-adapter.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';
import { useThrowawayCodexHome } from './codex-home.js';

const CLAUDE_MODEL = process.env.THREADGARDEN_TEST_CLAUDE_MODEL || 'sonnet';
const CODEX_MODEL = process.env.THREADGARDEN_TEST_CODEX_MODEL || 'gpt-6-luna';
/** The plan, two small threads, their reports and what the coordinator makes of them. */
const RUN_MS = 8 * 60_000;
/** Quiet for this long, nothing more comes by itself. */
const QUIET_MS = 5_000;
/** For the agents' processes to go, before the temp folder does. */
const EXIT_MS = 15_000;

const BROKEN = 'export const sum = (a, b) => a - b;\n';
const TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sum } from './sum.mjs';

test('adds two numbers', () => {
  assert.equal(sum(2, 3), 5);
});
`;
const REQUEST =
  'The test in this repository fails (run `node --test`). Split the fix into two threads, so that ' +
  'I can compare them: one Claude thread and one Codex thread, each fixing the same bug in ' +
  'sum.mjs on its own. Keep both tasks to a few sentences, and do not fix it yourself.';

useThrowawayCodexHome(`model = "${CODEX_MODEL}"\nmodel_reasoning_effort = "low"\n`);

const note = (label: string, value: unknown): void => {
  console.log(`[threadgarden-real] ${label}: ${JSON.stringify(value)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isRunning = (t: ChatThread) => ['queued', 'working', 'needsYou'].includes(t.state);

let root = '';
let repo = '';
let base = '';
let svc: ServiceHandle | undefined;
let adapter: MultiAdapter | undefined;

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 30_000 }).trim();

const call = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await svc!.router.dispatch(
    { id: 1, method, params },
    { clientId: 'threads-test', origin: 'local' },
  );
  if ('error' in r) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};
const threadsOf = async (id: string) =>
  (await call<{ items: ChatThread[] }>('chatThreads.list', { sessionId: id })).items;
/** What the chat holds; nothing for a thread whose chat was not made yet. */
const itemsOf = (id: string): ChatItem[] => svc!.host!.get(id)?.snapshot(500).items ?? [];
const requestsOf = (id: string) => itemsOf(id).filter((i) => i.kind === 'permissionRequest');
const reportsOf = (id: string) =>
  itemsOf(id).filter((i) => i.kind === 'user' && i.text.startsWith('[Threadgarden threads'));

/** One line per item, to tell what happened when the run went another way. */
const transcript = (id: string): string =>
  itemsOf(id)
    .map((i) => {
      if (i.kind === 'user') return `user: ${i.text}`;
      if (i.kind === 'assistantText') return `agent: ${i.markdown}`;
      if (i.kind === 'system') return `${i.level}: ${i.text}`;
      if (i.kind === 'toolCall')
        return `${i.name} ${i.status} ${JSON.stringify(i.input)} => ${i.resultText ?? ''}`;
      if (i.kind === 'permissionRequest') return `asked (${i.state}): ${i.title ?? i.toolName}`;
      return i.kind;
    })
    .map((line) => `  ${line.slice(0, 700)}`)
    .join('\n');
const story = async (id: string): Promise<string> => {
  const threads = await threadsOf(id);
  return [
    `coordinator (${svc!.host!.get(id)?.status}):\n${transcript(id)}`,
    ...threads.map((t) => `${t.agent} ${JSON.stringify(t)}:\n${transcript(t.sessionId)}`),
  ].join('\n');
};

/**
 * Answers the plan and follows the run until the coordinator and its threads
 * have been at rest for a while. Any other request is refused, and stays in the
 * chat for the test to find.
 */
const follow = async (
  id: string,
  approved?: ThreadProposal,
): Promise<{ proposal: ThreadProposal; threads: ChatThread[] }> => {
  const until = Date.now() + RUN_MS;
  let proposal = approved;
  let quietSince: number | undefined;
  while (Date.now() < until) {
    const threads = await threadsOf(id);
    for (const chat of [id, ...threads.map((t) => t.sessionId)]) {
      for (const r of requestsOf(chat)) {
        if (r.state !== 'pending') continue;
        const isPlan = chat === id && r.requestId.startsWith('threads-') && !proposal;
        if (isPlan) proposal = r.input as ThreadProposal;
        const plan: ThreadPlan | undefined = isPlan
          ? { threads: proposal!.threads, permissionMode: proposal!.permissionMode }
          : undefined;
        await call('chat.respond', {
          sessionId: chat,
          requestId: r.requestId,
          decision: isPlan ? 'allow' : 'deny',
          ...(plan && { updatedInput: plan }),
        });
      }
    }
    const status = svc!.host!.get(id)?.status;
    if (status === 'failed') throw new Error(`The coordinator failed.\n${await story(id)}`);
    if (status !== 'idle' || threads.some(isRunning)) quietSince = undefined;
    else quietSince ??= Date.now();
    if (quietSince !== undefined && Date.now() - quietSince > QUIET_MS) {
      if (!proposal) throw new Error(`No plan was proposed.\n${await story(id)}`);
      return { proposal, threads };
    }
    await sleep(250);
  }
  throw new Error(`Not done after ${RUN_MS / 60_000} minutes.\n${await story(id)}`);
};

/** Runs the repository's own test, as it was, on what a branch holds. */
const passesOn = (branch: string): boolean => {
  const dir = mkdtempSync(path.join(root, 'check-'));
  writeFileSync(path.join(dir, 'sum.mjs'), git('show', `${branch}:sum.mjs`));
  writeFileSync(path.join(dir, 'sum.test.mjs'), TEST);
  try {
    execFileSync(process.execPath, ['--test'], { cwd: dir, stdio: 'pipe', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'threadgarden-real-threads-')));
  repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { timeout: 30_000 });
  git('config', 'user.name', 'Wobble');
  git('config', 'user.email', 'wobble@example.com');
  // The threads commit here too; the user's own signing may ask for a passphrase.
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, 'sum.mjs'), BROKEN);
  writeFileSync(path.join(repo, 'sum.test.mjs'), TEST);
  git('add', '.');
  git('commit', '-qm', 'A sum that subtracts');
  base = git('rev-parse', 'HEAD');

  const claude = await findInstalledClaude(null);
  if (!('path' in claude)) throw new Error(`claude not usable: ${claude.detail}`);
  adapter = new MultiAdapter(new RealAdapter(), new CodexAdapter(path.join(root, 'data', 'codex')));
  svc = await startService({
    dataDir: path.join(root, 'data'),
    // Only the index reads it, and it has no business with the user's chats here.
    claudeConfigDir: path.join(root, 'claude'),
    adapter,
    claude,
    externalRun: async () => '[]',
    sessionEnv: { ...process.env, ANTHROPIC_MODEL: CLAUDE_MODEL },
    installSignalHandlers: false,
  });
  await call('settings.set', { chatThreads: true, autoTitles: false, autoResume: false });
});

afterEach(async () => {
  try {
    const chats = (svc?.host?.list() ?? []).flatMap((c) => svc!.host!.get(c.sessionId) ?? []);
    for (const chat of chats) if (chat.live) chat.end();
    // An agent that will not go must not keep the service, or the temp folder.
    await Promise.race([Promise.all(chats.map((chat) => chat.whenExited())), sleep(EXIT_MS)]);
  } finally {
    try {
      await svc?.close();
    } finally {
      adapter?.dispose();
      svc = undefined;
      adapter = undefined;
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  }
}, 60_000);

it.each(['claude', 'codex'] as const)(
  'a %s coordinator gets a fix from a Claude and a Codex thread',
  async (agent) => {
    const started = Date.now();
    const { sessionId: id } = await call<{ sessionId: string }>('chat.create', {
      cwd: repo,
      text: REQUEST,
      permissionMode: 'auto',
      ...(agent === 'codex' ? { model: 'codex:default' } : {}),
    });
    let { proposal, threads } = await follow(id);
    // Codex's sandbox often keeps a thread from committing, and it is up to the coordinator
    // whether it does so unasked.
    const left = threads.filter((t) => t.changes?.uncommitted).map((t) => t.agent);
    if (left.length > 0 && threads.every((t) => t.state === 'ready')) {
      await call('chat.send', {
        sessionId: id,
        text: 'Commit what your threads left uncommitted, with commit_thread.',
      });
      ({ proposal, threads } = await follow(id, proposal));
    }
    const told = await story(id);
    note(`${agent} coordinator`, {
      seconds: Math.round((Date.now() - started) / 1000),
      models: [id, ...threads.map((t) => t.sessionId)].map((c) => svc!.host!.get(c)?.header.model),
      modes: threads.map((t) => svc!.host!.get(t.sessionId)?.header.permissionMode),
      states: threads.map((t) => `${t.agent} ${t.state}`),
      reports: reportsOf(id).length,
      askedToCommit: left,
      tools: itemsOf(id).flatMap((i) => (i.kind === 'toolCall' ? [`${i.name} ${i.status}`] : [])),
    });
    if (process.env.THREADGARDEN_TEST_STORY === '1') console.log(told);

    expect(proposal, told).toMatchObject({ permissionMode: 'auto', unavailable: {} });
    expect(threads.map((t) => t.agent).sort(), told).toEqual(['claude', 'codex']);

    // The plan is all that was asked, in any of the chats.
    expect(requestsOf(id), told).toEqual([
      expect.objectContaining({ state: 'allowed', input: proposal }),
    ]);
    for (const t of threads) expect(requestsOf(t.sessionId), told).toEqual([]);

    for (const t of threads) {
      expect(t, told).toMatchObject({ state: 'ready', worktree: 'present' });
      expect(t.changes, told).toMatchObject({ uncommitted: false });
      expect(Number(git('rev-list', '--count', `${base}..${t.branch}`)), told).toBeGreaterThan(0);
      expect(passesOn(t.branch), told).toBe(true);
    }
    // The owner's own folder is as it was.
    expect(git('rev-parse', 'main'), told).toBe(base);
    expect(git('status', '--porcelain'), told).toBe('');

    const reports = reportsOf(id);
    expect([1, 2], told).toContain(reports.length);
    const lines = reports.flatMap((r) => (r.kind === 'user' ? r.text.split('\n') : []));
    for (const t of threads)
      expect(
        lines.filter((line) => line === `> Branch: ${t.branch}`),
        told,
      ).toHaveLength(1);
  },
  RUN_MS + 60_000,
);
