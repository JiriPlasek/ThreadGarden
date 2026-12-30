/** A service that a Codex thread's command started passes for no part of that command. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startService, type ServiceHandle } from '../../src/main.js';
import { cleanEnv } from '../../src/power/push-check.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';

let dir: string;
let svc: ServiceHandle | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'tg-codex-env-'));
  vi.stubEnv('CODEX_THREAD_ID', 'some-thread');
  vi.stubEnv('CODEX_TOOL_CALL_ID', 'some-call');
  vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
});
afterEach(async () => {
  await svc?.close();
  svc = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("hands the command's ids to no agent, terminal, git or other child", async () => {
  const adapter = new FakeAdapter();
  const pty = fakePtyFactory();
  svc = await startService({
    dataDir: path.join(dir, 'data'),
    claudeConfigDir: path.join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    shell: { pty: pty.factory, killTree: { platform: 'linux', signal: () => {}, run: () => {} } },
    installSignalHandlers: false,
  });
  const ok = async <T>(method: string, params: unknown): Promise<T> => {
    const r = await svc!.router.dispatch(
      { id: 1, method, params },
      { clientId: 't', origin: 'local' },
    );
    if ('error' in r) throw new Error(`${method}: ${r.error.message}`);
    return r.result as T;
  };
  const cwd = path.join(dir, 'app');
  mkdirSync(cwd);
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', { cwd, text: 'Hi' });
  const saved = await ok<{ id: string }>('processes.saveCommand', {
    sessionId,
    name: 'dev',
    command: 'dev',
  });
  await ok('processes.start', {
    sessionId,
    folder: '',
    entry: { kind: 'saved', id: saved.id },
    cols: 80,
    rows: 24,
  });
  const inherited = execFileSync(
    process.execPath,
    ['-p', 'JSON.stringify(Object.keys(process.env))'],
    { encoding: 'utf8' },
  );

  const given = {
    agent: Object.keys(adapter.started[0]!.options.env),
    process: Object.keys(pty.last().spawned.o.env),
    git: Object.keys(cleanEnv()),
    any: JSON.parse(inherited) as string[],
  };
  for (const [who, names] of Object.entries(given)) {
    expect(names, who).not.toContain('CODEX_THREAD_ID');
    expect(names, who).not.toContain('CODEX_TOOL_CALL_ID');
    // The rest of the environment is theirs.
    expect(names, who).toContain('CODEX_HOME');
  }
});
