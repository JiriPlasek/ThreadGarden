/** Opt-in CLI checks. Inference additionally needs THREADGARDEN_TEST_CODEX_INFERENCE=1. */
import { useThrowawayCodexHome } from './codex-home.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LiveSession } from '../../src/chat/live-session.js';
import { CodexAdapter } from '../../src/sdk/codex-adapter.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { MemoryRegistry } from '../chat/live-helpers.js';

// The threads these tests start never reach the user's Codex history.
useThrowawayCodexHome();

describe('installed Codex CLI', () => {
  it('initializes app-server and reads its model catalog', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-catalog-'));
    try {
      if (process.env.THREADGARDEN_TEST_CODEX_REAL_HOME !== '1')
        expect(path.basename(process.env.CODEX_HOME ?? '')).toMatch(/^tg-codex-home-/);
      const models = await new CodexAdapter(dir).models(process.env);
      expect(models.length).toBeGreaterThan(0);
      expect(models.every((model) => model.value.startsWith('codex:'))).toBe(true);
      // Exactly one is what a new thread uses when none is named.
      expect(models.filter((model) => model.isDefault)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it.skipIf(process.env.THREADGARDEN_TEST_CODEX_INFERENCE !== '1')(
    'streams a turn and resumes its remembered context in a fresh process',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-inference-'));
      const marker = 'threadgarden-codex-spring-823';
      let session: LiveSession | undefined;
      const options = {
        adapter: new MultiAdapter(new FakeAdapter(), new CodexAdapter(path.join(dir, 'journal'))),
        registry: new MemoryRegistry(),
        claudePath: '',
        env: process.env,
        now: Date.now,
        emit: () => {},
        model: 'codex:default',
        onError: () => {},
      };
      const wait = async (running: LiveSession): Promise<void> => {
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline && !['idle', 'failed'].includes(running.status)) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const errors = running.snapshot(100).items.filter((item) => item.kind === 'system');
        expect(running.status, JSON.stringify(errors)).toBe('idle');
      };
      try {
        session = LiveSession.create(
          dir,
          { text: `Remember marker ${marker}. Reply only CODEX_OK. Do not use tools.` },
          options,
        );
        await wait(session);
        expect(session.header.contextUsage?.max).toBeGreaterThan(0);
        expect(session.header.contextUsage?.used).toBeGreaterThan(0);
        expect(session.header.runtime).toBe('codex');
        expect(session.header.costUsd).toBeUndefined();
        const usage = await session.readUsage()?.();
        expect(usage).toMatchObject({ account: { runtime: 'codex' } });
        expect(session.snapshot(100).items).toContainEqual(
          expect.objectContaining({
            kind: 'assistantText',
            markdown: expect.stringContaining('CODEX_OK'),
          }),
        );
        const id = session.sessionId;
        session.end();
        await session.whenEnded();
        // No model/permission options supplied on restart: they come from the saved record.
        session = LiveSession.resume(id, dir, {
          ...options,
          adapter: new MultiAdapter(new FakeAdapter(), new CodexAdapter(path.join(dir, 'journal'))),
        });
        session.send({
          text: 'What marker did I ask you to remember? Reply with only the marker. Do not use tools.',
        });
        await wait(session);
        expect(session.snapshot(100).items).toContainEqual(
          expect.objectContaining({
            kind: 'assistantText',
            markdown: expect.stringContaining(marker),
          }),
        );
        expect(session.snapshot(100).items.some((item) => item.kind === 'toolCall')).toBe(false);
      } finally {
        session?.end();
        await session?.whenEnded();
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    },
  );

  it.skipIf(process.env.THREADGARDEN_TEST_CODEX_INFERENCE !== '1')(
    "fingerprints a thread by its own last turn, as Codex's turn list names it",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-revision-'));
      const codex = new CodexAdapter(path.join(dir, 'journal'));
      const adapter = new MultiAdapter(new FakeAdapter(), codex);
      let session: LiveSession | undefined;
      try {
        session = LiveSession.create(
          dir,
          { text: 'Reply only CODEX_OK. Do not use tools.' },
          {
            adapter,
            registry: new MemoryRegistry(),
            claudePath: '',
            env: process.env,
            now: Date.now,
            emit: () => {},
            model: 'codex:default',
            onError: () => {},
          },
        );
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline && !['idle', 'failed'].includes(session.status)) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(session.status).toBe('idle');
        session.reclaim();
        const checkpoint = session.idleResumeInfo;
        expect(checkpoint?.lastTurnId).toBeTruthy();
        // `thread/turns/list` must answer (rollout or paginated history; Codex 0.171
        // starts threads paginated) with the turn id the running process reported; and
        // size and time must not move after the process closed, or the shortcut would
        // never fire.
        expect(await adapter.historyRevision(session.sessionId)).toEqual(checkpoint);
      } finally {
        session?.end();
        await session?.whenEnded();
        adapter.dispose();
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    },
  );
});
