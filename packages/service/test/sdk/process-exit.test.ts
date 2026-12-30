/** The agents' real processes, played by a script: a session is over before its process is. */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LiveSession, realTimers } from '../../src/chat/live-session.js';
import type { AgentAdapter } from '../../src/sdk/adapter.js';
import { CodexAdapter } from '../../src/sdk/codex-adapter.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';
import { MemoryRegistry } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { tempDir } from '../temp.js';

/** Answers nothing, closes its output when its input ends, and writes a last file a while later. */
const slowAgent = () => {
  const dir = tempDir('tg-exit-');
  const script = join(dir, 'agent.mjs');
  const ready = join(dir, 'ready.txt');
  const last = join(dir, 'last.txt');
  writeFileSync(
    script,
    `import { closeSync, writeFileSync } from 'node:fs';
process.stdin.resume();
process.stdin.on('end', () => {
  closeSync(1);
  setTimeout(() => {
    writeFileSync(${JSON.stringify(last)}, 'x');
    process.exit(0);
  }, 400);
});
writeFileSync(${JSON.stringify(ready)}, 'x');
`,
  );
  return { dir, script, ready, last };
};

describe('the exit of an agent', () => {
  it.each(['claude', 'codex'])('is waited for after its session ended (%s)', async (agent) => {
    const { dir, script, ready, last } = slowAgent();
    const env = { PATH: process.env.PATH, HOME: dir, THREADGARDEN_CODEX_PATH: script };
    const adapter: AgentAdapter = new MultiAdapter(
      new RealAdapter(),
      new CodexAdapter(join(dir, 'codex')),
    );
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
    await s.whenExited();
    expect(existsSync(last)).toBe(true);
  });
});
