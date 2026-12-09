import { describe, expect, it } from 'vitest';
import { terminateTree, type KillTreeEnv } from '../../src/shell/kill-tree.js';

const env = (platform: NodeJS.Platform, throwing = false) => {
  const calls: string[] = [];
  const e: KillTreeEnv = {
    platform,
    signal: (pid, sig) => {
      calls.push(`signal ${pid} ${sig}`);
      if (throwing) throw new Error('ESRCH');
    },
    run: (file, args) => calls.push(`run ${file} ${args.join(' ')}`),
  };
  return { e, calls };
};

describe('terminateTree', () => {
  it('linux non-final: SIGTERM to the group, then pkill -TERM on the session', () => {
    const { e, calls } = env('linux');
    terminateTree(42, false, e);
    expect(calls).toEqual(['signal -42 SIGTERM', 'run pkill -TERM -s 42']);
  });
  it('linux final uses SIGKILL', () => {
    const { e, calls } = env('linux');
    terminateTree(42, true, e);
    expect(calls).toEqual(['signal -42 SIGKILL', 'run pkill -KILL -s 42']);
  });
  it('win32 final runs taskkill; non-final does nothing', () => {
    const a = env('win32');
    terminateTree(42, true, a.e);
    expect(a.calls).toEqual(['run taskkill /PID 42 /T /F']);
    const b = env('win32');
    terminateTree(42, false, b.e);
    expect(b.calls).toEqual([]);
  });
  it('a throwing signal still runs pkill', () => {
    const { e, calls } = env('linux', true);
    terminateTree(42, false, e);
    expect(calls).toEqual(['signal -42 SIGTERM', 'run pkill -TERM -s 42']);
  });
});
