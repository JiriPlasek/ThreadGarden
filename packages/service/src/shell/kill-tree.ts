import { spawn } from 'node:child_process';

export type KillTreeEnv = {
  platform: NodeJS.Platform;
  signal(pid: number, sig: NodeJS.Signals): void;
  run(file: string, args: string[]): void;
};

/** One step of ending a PTY's whole process tree: signal the group, then sweep its session. */
export const terminateTree = (pid: number, final: boolean, env: KillTreeEnv): void => {
  if (env.platform === 'win32') {
    if (final) env.run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try {
    env.signal(-pid, final ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // group already gone
  }
  env.run('pkill', [final ? '-KILL' : '-TERM', '-s', String(pid)]);
};

/** The real thing: never throws, leaves no zombie (detached, ignored stdio, unref'd). */
export const killTreeEnv = (): KillTreeEnv => ({
  platform: process.platform,
  signal: (pid, sig) => process.kill(pid, sig),
  run: (file, args) => {
    try {
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => {
        // pkill / taskkill missing
      });
      child.unref();
    } catch {
      // could not spawn
    }
  },
});
