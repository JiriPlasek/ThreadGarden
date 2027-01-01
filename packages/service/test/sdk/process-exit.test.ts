/** The agents' real processes, played by a script: a session is over before its process is. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LiveSession, realTimers } from '../../src/chat/live-session.js';
import type { AgentAdapter } from '../../src/sdk/adapter.js';
import { CodexAdapter } from '../../src/sdk/codex-adapter.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';
import { MemoryRegistry } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { tempDir } from '../temp.js';

/**
 * Answers nothing, and writes a last file a while after its input ended. What it went through
 * is in `trace`. It must not close its output: on macOS, Node then dies without a word.
 */
const slowAgent = () => {
  const dir = tempDir('tg-exit-');
  const script = join(dir, 'agent.mjs');
  const ready = join(dir, 'ready.txt');
  const last = join(dir, 'last.txt');
  const trace = join(dir, 'trace.txt');
  writeFileSync(
    script,
    `import { appendFileSync, writeFileSync } from 'node:fs';
const trace = (what) =>
  appendFileSync(${JSON.stringify(trace)}, Math.round(performance.now()) + ' ' + what + '\\n');
process.on('uncaughtException', (e) => (trace(e.stack), process.exit(1)));
for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, () => (trace(s), process.exit(1)));
process.on('exit', (code) => trace('exit ' + code));
process.stdin.resume();
process.stdin.on('end', () => {
  trace('input ended');
  setTimeout(() => {
    writeFileSync(${JSON.stringify(last)}, 'x');
    process.exit(0);
  }, 400);
});
writeFileSync(${JSON.stringify(ready)}, 'x');
`,
  );
  return { dir, script, ready, last, trace };
};

describe('the exit of an agent', () => {
  it.each(['claude', 'codex'])('is waited for after its session ended (%s)', async (agent) => {
    const { dir, script, ready, last, trace } = slowAgent();
    const env = { PATH: process.env.PATH, HOME: dir, THREADGARDEN_CODEX_PATH: script };
    const adapter: AgentAdapter = new MultiAdapter(
      new RealAdapter(),
      new CodexAdapter(join(dir, 'codex')),
    );
    const started = vi.spyOn(adapter, 'start');
    const s = LiveSession.create(
      dir,
      { text: 'Hello' },
      {
        adapter,
        registry: new MemoryRegistry(),
        claudePath: script,
        env,
        emit: () => {},
        now: Date.now,
        timers: realTimers,
        onError: () => {},
        ...(agent === 'codex' ? { model: 'codex:default' } : {}),
      },
    );
    await eventually(() => existsSync(ready));
    s.end();
    // Asked itself, as the end of the chat's messages may have waited for the process too.
    await started.mock.results[0]!.value.exited();
    expect(existsSync(last), existsSync(trace) ? readFileSync(trace, 'utf8') : 'no trace').toBe(
      true,
    );
    await s.whenExited();
  });
});
