import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { startService, type ServiceHandle } from '../../src/main.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';
import { findInstalledClaude } from '../../src/sdk/claude-path.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { CodexAdapter } from '../../src/sdk/codex-adapter.js';
import { eventually } from '../e2e/ws-client.js';
import { useThrowawayCodexHome } from './codex-home.js';

useThrowawayCodexHome();

it.skipIf(process.env.THREADGARDEN_TEST_TEAM !== '1')(
  'passes a marker from Claude to Codex and delegates back to Claude',
  async () => {
    const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    if (!claudeConfigDir || !path.basename(claudeConfigDir).startsWith('tg-team-check-'))
      throw new Error('Use an isolated tg-team-check-* Claude home.');
    const claude = await findInstalledClaude(null);
    if (!('path' in claude)) throw new Error(claude.detail);
    const root = await mkdtemp(path.join(os.tmpdir(), 'tg-pair-'));
    const cwd = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    const adapter = new MultiAdapter(
      new RealAdapter(),
      new CodexAdapter(path.join(dataDir, 'codex')),
    );
    let svc: ServiceHandle | undefined;
    const source = randomUUID();
    const target = 'codex-' + randomUUID();
    try {
      await mkdir(cwd);
      const service = (svc = await startService({
        dataDir,
        claudeConfigDir,
        adapter,
        claude,
        externalRun: async () => '[]',
        installSignalHandlers: false,
      }));
      const call = async (method: string, params: unknown) => {
        const response = await service.router.dispatch(
          { id: 1, method, params },
          { clientId: 'team-test', origin: 'local' },
        );
        if ('error' in response)
          throw new Error(response.error.code + ' ' + response.error.message);
        return response.result;
      };
      await call('settings.set', { autoTitles: false });
      const marker = 'TEAM_' + randomUUID();
      await call('chat.create', {
        sessionId: source,
        cwd,
        text: 'Remember ' + marker + '. Reply only READY. Do not use any tools.',
      });
      await eventually(() => service.host!.get(source)?.status === 'idle', 90000);
      expect(
        service.host!.get(source)?.lastCompletedTurn?.success,
        'The initial Claude turn failed before switching agents. Check the isolated login.',
      ).toBe(true);
      await call('chat.switchAgent', { sessionId: source, targetSessionId: target });
      await call('chat.teamSend', {
        sessionId: target,
        mode: 'delegate',
        rounds: 1,
        text: 'Do not use tools. Codex, look up the TEAM_ marker in the prior conversation and reply with exactly one line: @Claude reply only ACK_ followed by the full marker. Claude, do this without using tools.',
      });
      await eventually(
        async () =>
          !((await call('chat.teamStatus', { sessionId: target })) as { running: boolean }).running,
        120000,
      );
      expect(await call('chat.teamStatus', { sessionId: target })).toEqual({ running: false });
      for (const id of [target, source]) {
        const items = service.host!.get(id)?.snapshot(50).items ?? [];
        expect(
          items.some(
            (i) =>
              i.kind === 'assistantText' &&
              i.markdown.includes(id === target ? marker : 'ACK_' + marker),
          ),
        ).toBe(true);
      }
    } finally {
      for (const id of [target, source]) {
        const session = svc?.host?.get(id);
        if (session?.live) {
          session.end();
          await session.whenEnded();
        }
      }
      await svc?.close();
      adapter.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    }
  },
);
