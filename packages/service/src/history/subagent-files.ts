/**
 * The state of a chat's subagent transcripts, so the ones that did not change
 * are not read again: the SDK reads them but does not say when they changed.
 * Only their names, sizes and times are looked at; no transcript is opened here.
 */
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const TRANSCRIPT = /^agent-(.+)\.jsonl$/;

/**
 * Size and modification time of each transcript under
 * `<project>/<sessionId>/subagents` (deeper folders too: a workflow's agents),
 * by agent id. A chat with a folder in two projects has both in one value.
 */
export const subagentRevisions = async (
  projectsDir: string,
  sessionId: string,
): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  if (path.basename(sessionId) !== sessionId) return out;
  const projects = (await readdir(projectsDir).catch(() => [])).sort();
  const found = await Promise.all(
    projects.map(async (project) => {
      const dir = path.join(projectsDir, project, sessionId, 'subagents');
      const names = await readdir(dir, { recursive: true }).catch(() => []);
      return Promise.all(
        names.map(async (name) => {
          const agentId = TRANSCRIPT.exec(path.basename(name))?.[1];
          if (agentId === undefined) return undefined;
          const s = await stat(path.join(dir, name)).catch(() => undefined);
          return s ? { agentId, revision: `${s.size}:${s.mtimeMs}` } : undefined;
        }),
      );
    }),
  );
  for (const f of found.flat()) {
    if (!f) continue;
    const other = out.get(f.agentId);
    out.set(f.agentId, other === undefined ? f.revision : `${other} ${f.revision}`);
  }
  return out;
};
