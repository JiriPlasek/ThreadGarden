import {
  FILES_CAPABILITY,
  FILES_ERRORS,
  PROTOCOL_VERSION,
  type ChangedFile,
  type ChatItem,
  type FileBaseline,
  type FileContent,
  type FileEntry,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import type userEvent from '@testing-library/user-event';
import { expect } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import WorkspaceAsk from '../../src/lib/components/files/WorkspaceAsk.svelte';
import { LOCAL, here, machineInfo, setup, summary } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { editors } from './fake-editor';

/**
 * A chat view on a fake service serving a small project (`files.*`), for the
 * files UI's tests. Each test file mocks the editor with `./fake-editor`
 * (`vi.mock('../../src/lib/editor/load', () => import('./fake-editor'))`).
 */

export const SID = 's1';
export const KEY = here(SID);

export const entry = (
  name: string,
  kind: FileEntry['kind'] = 'file',
  ignored = false,
): FileEntry => ({
  name,
  kind,
  size: kind === 'file' ? 10 : undefined,
  mtimeMs: 1,
  ignored,
});

/** A project on the fake service: folders' entries, files' contents, what the chat changed. */
export type Project = {
  folders: Record<string, FileEntry[]>;
  files: Record<string, string>;
  reads?: Record<string, FileContent>;
  edited?: ChangedFile[];
  sinceStart?: { commit: string; since: number; files: ChangedFile[] } | null;
  baselines?: Record<string, FileBaseline>;
  /** What `files.delete` answers for `trashed` (default: the bin takes it). */
  trashed?: boolean;
  /** The bin there refuses the delete (`TRASH_FAILED`), saying this. */
  binRefuses?: string;
};

export const PROJECT: Project = {
  folders: {
    '': [entry('src', 'folder'), entry('node_modules', 'folder', true), entry('README.md')],
    src: [entry('a.ts'), entry('b.ts')],
  },
  files: { 'README.md': '# Hello\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'b\n' },
  edited: [{ path: 'src/a.ts', change: 'modified', at: 2 }],
  sinceStart: {
    commit: 'abc1234def',
    since: Date.UTC(2026, 10, 3),
    files: [
      { path: 'src/a.ts', change: 'modified', at: 2 },
      { path: 'src/new.ts', change: 'added', at: 3 },
    ],
  },
  baselines: { 'src/a.ts': { kind: 'text', content: 'export const a = 0;\n', lossy: false } },
};

const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The fake `files.*` methods over `p` (writes change it; versions count writes). */
export const serveFiles = (server: FakeServer, p: Project): void => {
  const exists = (path: string): boolean =>
    p.folders[parentOf(path)]?.some((e) => e.name.toLowerCase() === baseOf(path).toLowerCase()) ??
    false;
  /** Takes `path` out of its folder's listing (and, `all`, its files and folders). */
  const remove = (path: string, all: boolean): void => {
    const folder = p.folders[parentOf(path)];
    if (folder)
      folder.splice(
        folder.findIndex((e) => e.name === baseOf(path)),
        1,
      );
    if (!all) return;
    for (const k of Object.keys(p.files)) {
      if (k === path || k.startsWith(`${path}/`)) delete p.files[k];
    }
    for (const k of Object.keys(p.folders)) {
      if (k === path || k.startsWith(`${path}/`)) delete p.folders[k];
    }
  };
  /** Makes the folder `path` and its parents, in their listings. */
  const makeFolders = (path: string): void => {
    if (path === '' || p.folders[path]) return;
    makeFolders(parentOf(path));
    p.folders[parentOf(path)]!.push(entry(baseOf(path), 'folder'));
    p.folders[path] = [];
  };
  const versions = new Map<string, number>();
  const versionOf = (path: string): string => `v${versions.get(path) ?? 0}`;
  Object.assign(server.handlers, {
    'files.list': (params: unknown) => {
      const { path } = params as { path: string };
      const entries = p.folders[path];
      if (!entries) throw new RpcFail(FILES_ERRORS.notFound);
      return { path, entries, truncated: false };
    },
    'files.read': (params: unknown) => {
      const { path } = params as { path: string };
      if (p.reads?.[path]) return p.reads[path];
      const content = p.files[path];
      if (content === undefined) throw new RpcFail(FILES_ERRORS.notFound);
      return {
        kind: 'text',
        content,
        version: versionOf(path),
        size: content.length,
        eol: content.includes('\r\n') ? 'crlf' : 'lf',
        lossy: false,
      } satisfies FileContent;
    },
    'files.write': (params: unknown) => {
      const { path, content, version } = params as {
        path: string;
        content: string;
        version: string | null;
      };
      if (version === null) {
        // A new file: refused when anything is there.
        if (exists(path)) throw new RpcFail(FILES_ERRORS.changedOnDisk);
        const folder = p.folders[parentOf(path)];
        if (!folder) throw new RpcFail(FILES_ERRORS.notFound);
        folder.push(entry(baseOf(path)));
      } else if (version !== versionOf(path)) throw new RpcFail(FILES_ERRORS.changedOnDisk);
      p.files[path] = content;
      versions.set(path, (versions.get(path) ?? 0) + 1);
      return { version: versionOf(path) };
    },
    // Rename, delete, new folder (`files-manage`): on the project's listings and files.
    'files.rename': (params: unknown) => {
      const { from, to } = params as { from: string; to: string };
      if (!exists(from)) throw new RpcFail(FILES_ERRORS.notFound);
      if (exists(to) && from.toLowerCase() !== to.toLowerCase()) {
        throw new RpcFail(FILES_ERRORS.exists, `${to} already exists`);
      }
      const e = p.folders[parentOf(from)]!.find((x) => x.name === baseOf(from))!;
      remove(from, false);
      makeFolders(parentOf(to));
      p.folders[parentOf(to)]!.push({ ...e, name: baseOf(to) });
      const moved = (path: string): string | null =>
        path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : null;
      for (const [path, content] of Object.entries(p.files)) {
        const m = moved(path);
        if (m === null) continue;
        delete p.files[path];
        p.files[m] = content;
      }
      for (const [path, entries] of Object.entries(p.folders)) {
        const m = moved(path);
        if (m === null) continue;
        delete p.folders[path];
        p.folders[m] = entries;
      }
      return {};
    },
    'files.delete': (params: unknown) => {
      const { path, dryRun, trash } = params as { path: string; dryRun?: boolean; trash?: boolean };
      if (!exists(path)) throw new RpcFail(FILES_ERRORS.notFound);
      const bin = p.trashed ?? true;
      if (dryRun) return { trashed: bin };
      if (trash === true && (!bin || p.binRefuses)) {
        throw new RpcFail(
          FILES_ERRORS.trashFailed,
          `It couldn't go to the bin: ${p.binRefuses ?? 'this machine has no bin for it now'}`,
        );
      }
      remove(path, true);
      return { trashed: trash ?? bin };
    },
    'files.mkdir': (params: unknown) => {
      const { path } = params as { path: string };
      if (exists(path)) throw new RpcFail(FILES_ERRORS.exists, `${path} already exists`);
      makeFolders(path);
      return {};
    },
    'files.changes': () => ({ edited: p.edited ?? [], sinceStart: p.sinceStart ?? null }),
    'files.baseline': (params: unknown) => {
      const { path } = params as { path: string };
      return p.baselines?.[path] ?? { kind: 'unknown' };
    },
    'files.watch': () => ({}),
    'files.resolve': (params: unknown) => {
      const { path } = params as { path: string };
      return {
        matches: Object.keys(p.files)
          .filter((f) => f === path || f.endsWith(`/${path}`))
          .sort(),
      };
    },
    'files.suggest': (params: unknown) => {
      const { query } = params as { query: string };
      return Object.keys(p.files)
        .filter((f) => f.includes(query))
        .map((path) => ({ path, kind: 'file' as const }));
    },
  });
  // Someone else saves a file: its version moves on.
  (server as FakeServer & { touch: (path: string, content: string) => void }).touch = (
    path,
    content,
  ) => {
    p.files[path] = content;
    versions.set(path, (versions.get(path) ?? 0) + 1);
    server.push('files.changed', { sessionId: SID, path, version: versionOf(path) });
  };
};

export type Options = {
  project?: Project;
  capabilities?: string[];
  stored?: Record<string, unknown>;
  /** The chat was just made from the new-chat dialog: its composer takes the focus. */
  focusComposer?: boolean;
  /** The chat's transcript. */
  items?: ChatItem[];
  /** The chat's folder (default the harness's `/work/alpha`). */
  cwd?: string;
};

export const renderChat = async (o: Options = {}) => {
  const project: Project = structuredClone(o.project ?? PROJECT);
  const env = await setup((server) => {
    server.handlers.hello = () => ({
      serviceVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: machineInfo(LOCAL, 'my-host', o.capabilities ?? ['remote', FILES_CAPABILITY]),
    });
    server.handlers['uiState.get'] = (params: unknown) => ({
      value: o.stored?.[(params as { key: string }).key] ?? null,
    });
    server.handlers['chat.open'] = () => ({
      summary: summary(SID, { status: 'idle', live: true, ...(o.cwd ? { cwd: o.cwd } : {}) }),
      header: {},
      items: o.items ?? [],
      hasMore: false,
      seq: 1,
      tasks: [
        {
          taskId: 'build',
          kind: 'shell',
          taskType: 'local_bash',
          description: 'Build',
          status: 'completed',
          startedAt: 1,
          endedAt: 2,
        },
      ],
    });
    server.handlers['chat.commands'] = () => [];
    serveFiles(server, project);
  });
  await env.app.settings.restoreActivity();
  env.app.tabs.openTab(SID);
  if (o.focusComposer) env.app.interaction.focusComposer(SID);
  const view = render(ChatView, {
    props: { ref: { machineId: LOCAL, sessionId: SID } },
    context: env.context,
  });
  render(WorkspaceAsk, { context: env.context });
  await waitFor(() => expect(env.app.chats.get(SID)?.loaded).toBe(true));
  const touch = (path: string, content: string): void =>
    (env.server as FakeServer & { touch: (p: string, c: string) => void }).touch(path, content);
  return { ...env, view, project, touch, workspace: env.app.workspaces.of(KEY) };
};

export const panel = () => screen.queryByRole('region', { name: 'Files' });
export const tree = () => screen.getByRole('tree');
export const row = (name: string) => within(tree()).getByRole('treeitem', { name });

/** Opens the Files panel with its button. */
export const openPanel = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Files panel' }));
  await waitFor(() => expect(row('README.md')).toBeTruthy());
};

/** Opens `path` (a file of the project's root or src) from the panel. */
export const openFile = async (user: ReturnType<typeof userEvent.setup>, path: string) => {
  if (path.startsWith('src/')) {
    await user.click(row('src'));
    await waitFor(() => expect(row(path.slice(4))).toBeTruthy());
    await user.click(row(path.slice(4)));
  } else {
    await user.click(row(path));
  }
  await waitFor(() => expect(editors.at(-1)?.options.path).toBe(path));
  return editors.at(-1)!;
};

export const typeInto = (textarea: HTMLTextAreaElement, text: string): void => {
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
};
