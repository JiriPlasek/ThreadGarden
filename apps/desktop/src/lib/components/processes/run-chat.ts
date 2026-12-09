import { STABLE_ORDER, type ChatSummary, type Place, type Project } from '@threadgarden/protocol';
import type { MachineScope } from '#lib/state/scope.js';

/** Chats read per project holding a run folder when looking for one to open a run in. */
export const RUN_CHAT_LOOKUP_LIMIT = 50;
/**
 * The newest active chats of a machine read to find a run's chats by their
 * folder, wherever their project is (a git worktree's chats are its
 * repository's project, though the worktree usually sits beside it).
 */
export const RUN_CHAT_ACTIVE_LIMIT = 200;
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

/** A run's chat to open it in (null: none) and its project (by its chats, else by path). */
export type RunPlace = { chat: ChatSummary | null; project: Project | undefined };

/**
 * Where a run belongs on `scope`'s machine: the most recently active chat
 * whose folder is the run folder or holds it, and that chat's project. Read
 * from the chats of the projects whose folder holds the run folder, and from
 * the machine's newest active chats (a worktree's chats are listed under its
 * repository's project, whose folder doesn't hold the worktree). With no
 * such chat, the project is the innermost one holding the run folder.
 */
export const placeOfRun = async (
  scope: Pick<MachineScope, 'api' | 'places'>,
  runFolder: string,
  windows: boolean,
): Promise<RunPlace> => {
  const projects = scope.places.projects;
  const list = (place: Place, limit: number): Promise<ChatSummary[]> =>
    scope.api.request('sessions.list', { place, limit, order: STABLE_ORDER }).then(
      (r) => r.items,
      () => [],
    );
  const lists = await Promise.all([
    list({ kind: 'active' }, RUN_CHAT_ACTIVE_LIMIT),
    ...projects
      .filter((p) => folderIn(p.path, runFolder, windows) !== null)
      .map((p) => list({ kind: 'project', projectId: p.projectId }, RUN_CHAT_LOOKUP_LIMIT)),
  ]);
  let chat: ChatSummary | null = null;
  for (const c of lists.flat()) {
    if (folderIn(c.cwd, runFolder, windows) === null) continue;
    if (!chat || c.lastActivity > chat.lastActivity) chat = c;
  }
  const project =
    (chat && projects.find((p) => p.projectId === chat.projectId)) ??
    projectOfRun(projects, runFolder, windows);
  return { chat, project };
};
