import { readdir, readFile } from 'node:fs/promises';

/** Which commands to end: all that the Codex thread ran, or these calls of it. */
export type CodexCommands = { threadId: string; itemIds?: readonly string[] };

const ROUNDS = 5;
const THREAD = 'CODEX_THREAD_ID';
const CALL = 'CODEX_TOOL_CALL_ID';

/**
 * Takes the ids out of the service's own environment, before it starts anything: it may
 * itself come from a thread's command, and its agents would end with that thread.
 */
export const leaveCodexCommand = (env: NodeJS.ProcessEnv = process.env): void => {
  delete env[THREAD];
  delete env[CALL];
};

/** The processes of those commands. Codex names the thread and the call in their environment. */
const processesOf = async ({ threadId, itemIds }: CodexCommands): Promise<number[]> => {
  const pids = (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(
    pids.map(async (pid) => {
      // Another user's can't be read, and one that is gone has none.
      const env = (await readFile(`/proc/${pid}/environ`, 'latin1').catch(() => '')).split('\0');
      const ours =
        env.includes(`${THREAD}=${threadId}`) &&
        (!itemIds || itemIds.some((id) => env.includes(`${CALL}=${id}`)));
      return ours ? [Number(pid)] : [];
    }),
  );
  return found.flat().filter((pid) => pid !== process.pid);
};

/**
 * Ends what Codex leaves of its commands on Linux: it kills its sandbox's outer process,
 * and the command inside, in a session of its own, runs on.
 */
export const endCodexLeftovers = async (commands: CodexCommands): Promise<void> => {
  if (process.platform !== 'linux' || !commands.threadId) return;
  // Again while there are any: one may have started another meanwhile.
  for (let round = 0; round < ROUNDS; round++) {
    const pids = await processesOf(commands);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }
};
