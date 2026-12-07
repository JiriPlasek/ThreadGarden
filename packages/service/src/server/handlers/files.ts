/**
 * Router handlers for files: `@` mention suggestions (`files.suggest`), and
 * files in a chat (protocol 17, the `files` capability): browse, read and
 * save the chat's project files, format them with the project's own tools
 * (`files-format`), find a linked file by its path ending (`files-resolve`),
 * go to definition (`files-definition`), blame them (`files-blame`), rename,
 * delete and make folders (`files-manage`), what the chat changed and the
 * earlier versions,
 * and change notices for the files a connection has open. Every path is
 * relative to the chat's working folder and stays inside it.
 */
import { FILE_RESOLVE_MAX, FILES_ERRORS } from '@threadgarden/protocol';
import { Blamer } from '../../files/blame.js';
import type { ChatFiles } from '../../files/changes.js';
import { readContent, writeContent } from '../../files/content.js';
import type { Definitions } from '../../files/definition.js';
import type { FileIndex } from '../../files/file-index.js';
import { formatContent } from '../../files/format.js';
import { listFolder } from '../../files/listing.js';
import { deletePath, makeFolder, renamePath } from '../../files/manage.js';
import { checkWindowsNames } from '../../files/names.js';
import { relSegments } from '../../files/project-path.js';
import type { TrashEnv } from '../../files/trash.js';
import type { FileWatches } from '../../files/watch.js';
import { ServiceError, type Router } from '../router.js';

export type FilesDeps = {
  /** The chat's working folder; null: known, without one; undefined: not known here. */
  cwdOf(sessionId: string): Promise<string | null | undefined>;
  chatFiles: ChatFiles;
  watches: FileWatches;
  /** Go to definition (`files-definition`); its owner closes it. */
  definitions: Definitions;
  /** A worker in WSL: a Windows drive's deleted item goes to the Recycle Bin. */
  host?: 'wsl';
  /** Tests: the bin's environment for `files.delete`. */
  trash?: Partial<TrashEnv>;
};

export const registerFileHandlers = (
  router: Router,
  deps: { index: FileIndex; files?: FilesDeps },
): void => {
  router.register('files.suggest', async (p) => deps.index.suggest(p.cwd, p.query, p.limit));
  const files = deps.files;
  if (!files) return;

  const project = async (sessionId: string): Promise<string> => {
    const cwd = await files.cwdOf(sessionId);
    if (!cwd) throw new ServiceError(FILES_ERRORS.noProject, 'This chat has no folder here');
    return cwd;
  };

  router.register('files.list', async (p) => listFolder(await project(p.sessionId), p.path));
  router.register('files.read', async (p) => readContent(await project(p.sessionId), p.path));
  /** Where the chat's machine is, for the names a Windows disk won't keep. */
  const where = {
    ...(files.host ? { host: files.host } : {}),
    ...(files.trash?.platform ? { platform: files.trash.platform } : {}),
  };
  router.register('files.write', async (p) => {
    const cwd = await project(p.sessionId);
    // A new file (no version yet) gets a name Windows keeps as typed.
    if (p.version === null) checkWindowsNames(relSegments(p.path), cwd, where);
    return writeContent(cwd, p.path, p.content, p.version);
  });
  router.register('files.format', async (p) =>
    formatContent(await project(p.sessionId), p.path, p.content, p.eol),
  );
  router.register('files.resolve', async (p) => {
    const cwd = await project(p.sessionId);
    // A path that leaves the folder (`..`, absolute) is refused like any `files.*` path.
    const rel = relSegments(p.path).join('/');
    const { matches, total } = await deps.index.endingWith(cwd, rel, FILE_RESOLVE_MAX);
    return total > matches.length ? { matches, more: total - matches.length } : { matches };
  });
  router.register('files.definition', async (p) =>
    files.definitions.find(await project(p.sessionId), p.path, p.line, p.column, p.content),
  );
  const blamer = new Blamer();
  router.register('files.blame', async (p) => blamer.blame(await project(p.sessionId), p.path));
  router.register('files.changes', async (p) =>
    files.chatFiles.changes(p.sessionId, await project(p.sessionId)),
  );
  router.register('files.baseline', async (p) =>
    files.chatFiles.baseline(p.sessionId, await project(p.sessionId), p.path, p.source),
  );

  // Rename, delete, new folder (`files-manage`). Afterwards the files watched
  // at those paths are told at once, and the folder's file list is read again.
  const changed = async (sessionId: string, cwd: string, rels: string[]): Promise<void> => {
    deps.index.invalidate(cwd);
    await files.watches.touch(sessionId, rels);
  };
  const tidy = (rel: string): string => relSegments(rel).join('/');
  router.register('files.rename', async (p) => {
    const cwd = await project(p.sessionId);
    await renamePath(cwd, p.from, p.to, where);
    await changed(p.sessionId, cwd, [tidy(p.from), tidy(p.to)]);
    return {};
  });
  router.register('files.delete', async (p) => {
    const cwd = await project(p.sessionId);
    const r = await deletePath(cwd, p.path, {
      dryRun: p.dryRun === true,
      ...(p.trash === undefined ? {} : { trash: p.trash }),
      ...(files.host ? { host: files.host } : {}),
      ...(files.trash ? { env: files.trash } : {}),
    });
    if (!p.dryRun) await changed(p.sessionId, cwd, [tidy(p.path)]);
    return r;
  });
  router.register('files.mkdir', async (p) => {
    const cwd = await project(p.sessionId);
    await makeFolder(cwd, p.path, where);
    await changed(p.sessionId, cwd, [tidy(p.path)]);
    return {};
  });

  /** Connections whose close drops their watches. */
  const connections = new Map<string, { closed: boolean }>();
  router.register('files.watch', async (p, ctx) => {
    const cwd = await project(p.sessionId);
    // No socket to tell (an in-process call): nothing to watch for.
    if (!ctx.send || !ctx.onClose) return {};
    const id = ctx.clientId;
    let conn = connections.get(id);
    if (!conn) {
      const c = { closed: false };
      conn = c;
      connections.set(id, c);
      ctx.onClose(() => {
        c.closed = true;
        connections.delete(id);
        files.watches.drop(id);
      });
    }
    await files.watches.set(id, ctx.send, p.sessionId, cwd, p.paths, {
      listed: p.changed ?? [],
    });
    // Closed while the paths were looked at: nothing may stay watched for it.
    if (conn.closed) files.watches.drop(id);
    return {};
  });
};
