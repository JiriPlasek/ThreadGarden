import { describe, expect, it } from 'vitest';
import { terminateTree } from '../../src/shell/kill-tree.js';
import { mockKillTree, mockPty } from '../../src/testing/mock-pty.js';

const spawn = (command: string) => mockPty('mock-sh', ['-c', command], {} as never);

describe('mock PTY: ending a process tree', () => {
  it('every mock process has a pid of its own', () => {
    const a = spawn('ignore-int');
    const b = spawn('ignore-int');
    expect(a.pid).not.toBe(b.pid);
    a.kill();
    b.kill();
  });

  it('the tree killer ends the process with that pid, Ctrl-C or not, and only it', () => {
    const a = spawn('ignore-int');
    const b = spawn('ignore-int');
    const exits: { exitCode: number; signal?: number }[] = [];
    a.onExit((e) => exits.push(e));
    b.onExit(() => exits.push({ exitCode: -1 }));
    terminateTree(a.pid, false, mockKillTree);
    expect(exits).toEqual([{ exitCode: 0, signal: 15 }]);
    // Gone already, and a pid that never was: nothing happens.
    terminateTree(a.pid, true, mockKillTree);
    terminateTree(1, true, mockKillTree);
    expect(exits).toHaveLength(1);
    b.kill();
  });
});

describe('mock PTY: a dev server', () => {
  it('npm run dev prints where it serves, then runs until Ctrl-C', async () => {
    const p = spawn('npm run dev');
    let out = '';
    const exits: { exitCode: number; signal?: number }[] = [];
    p.onData((d) => (out += d));
    p.onExit((e) => exits.push(e));
    await new Promise((r) => setTimeout(r, 20));
    expect(out).toContain('VITE ready');
    expect(out).toContain('➜  Local: http://localhost:5173/');
    expect(exits).toEqual([]);
    p.write('\u0003');
    expect(exits).toEqual([{ exitCode: 130 }]);
  });
});
