import { STABLE_ORDER, type ChatSummary, type Project } from '@threadgarden/protocol';
import type { MachineScope } from '#lib/state/scope.js';

/** Chats read per project when looking for one to open a run in. */
export const RUN_CHAT_LOOKUP_LIMIT = 50;

/** `/` separators and no trailing one (Windows: `\` read as `/`). */
const plain = (path: string, windows: boolean): string =>
  (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '');

/**
 * `runFolder` relative to `folder` ('' the folder itself, `/` separators),
 * or null when it isn't the folder or inside it. Both absolute; on a Windows
 * machine case doesn't count and either separator does.
 */
export const folderIn = (folder: string, runFolder: string, windows: boolean): string | null => {
  const f = plain(folder, windows);
  const r = plain(runFolder, windows);
  const [fk, rk] = windows ? [f.toLowerCase(), r.toLowerCase()] : [f, r];
  if (rk === fk) return '';
  if (!rk.startsWith(`${fk}/`)) return null;
  return r.slice(f.length + 1);
};

/** The project a run belongs to: the innermost project folder holding it. */
export const projectOfRun = (
  projects: readonly Project[],
  runFolder: string,
  windows: boolean,
): Project | undefined => {
  let best: Project | undefined;
  for (const p of projects) {
    if (folderIn(p.path, runFolder, windows) === null) continue;
    if (!best || p.path.length > best.path.length) best = p;
  }
  return best;
};

/**
 * The most recently active chat of `scope`'s machine whose folder is the run
 * folder or holds it (read from the projects holding it), or null with none.
 */
export const newestChatFor = async (
  scope: Pick<MachineScope, 'api' | 'places'>,
  runFolder: string,
  windows: boolean,
): Promise<ChatSummary | null> => {
  const projects = scope.places.projects.filter(
    (p) => folderIn(p.path, runFolder, windows) !== null,
  );
  const lists = await Promise.all(
    projects.map((p) =>
      scope.api
        .request('sessions.list', {
          place: { kind: 'project', projectId: p.projectId },
          limit: RUN_CHAT_LOOKUP_LIMIT,
          order: STABLE_ORDER,
        })
        .then(
          (r) => r.items,
          () => [],
        ),
    ),
  );
  let best: ChatSummary | null = null;
  for (const c of lists.flat()) {
    if (folderIn(c.cwd, runFolder, windows) === null) continue;
    if (!best || c.lastActivity > best.lastActivity) best = c;
  }
  return best;
};
