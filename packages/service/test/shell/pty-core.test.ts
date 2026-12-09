import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtyCore, SHELL_COALESCE_MS, SHELL_STOP_GRACE_MS } from '../../src/shell/pty-core.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';

const timers = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
};

const setup = (scrollbackChars = 1000, withTerminate = false) => {
  const pty = fakePtyFactory();
  const chunks: { offset: number; data: string }[] = [];
  const exits: unknown[] = [];
  const terminated: boolean[] = [];
  const states: string[] = [];
  const core = new PtyCore(
    { command: 'x', cwd: '/w', cols: 80, rows: 24, env: { PATH: '/bin' }, scrollbackChars },
    {
      pty: pty.factory,
      line: (c) => ({ file: 'bash', args: ['-c', c] }),
      now: () => Date.now(),
      timers,
      onChunk: (offset, data) => chunks.push({ offset, data }),
      onExit: (code, reason) => exits.push([code, reason]),
      onState: (s) => states.push(s),
      ...(withTerminate ? { terminate: (_p, final) => void terminated.push(final) } : {}),
    },
  );
  return { pty, core, chunks, exits, terminated, states };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

describe('PtyCore', () => {
  it('keeps the last scrollbackChars characters at a line start', () => {
    const { pty, core } = setup(10);
    pty.last().emit('aaaa\nbbbb\ncccc\n');
    vi.advanceTimersByTime(SHELL_COALESCE_MS);
    expect(core.view()).toEqual({ output: 'cccc\n', offset: 10 });
  });
  it('calls terminate(false) after the grace and terminate(true) after a second', () => {
    const { pty, core, terminated, exits, states } = setup(1000, true);
    core.stop();
    expect(states).toEqual(['stopping']);
    expect(pty.last().written).toEqual(['\x03']);
    vi.advanceTimersByTime(SHELL_STOP_GRACE_MS);
    expect(terminated).toEqual([false]);
    vi.advanceTimersByTime(SHELL_STOP_GRACE_MS);
    expect(terminated).toEqual([false, true]);
    expect(exits).toEqual([[null, 'stopped']]);
  });
  it('reports stopped after stop() when the process exits', () => {
    const { pty, core, exits } = setup();
    core.stop();
    pty.last().exit(0);
    expect(exits).toEqual([[0, 'stopped']]);
  });
});
