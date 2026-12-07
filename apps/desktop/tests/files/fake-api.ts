import { FILES_ERRORS, type FileContent } from '@threadgarden/protocol';
import { vi } from 'vitest';
import { RequestError } from '../../src/lib/service/client';
import type { Api } from '../../src/lib/state/api';

type Handler = (params: Record<string, unknown>) => unknown;

/**
 * A fake service client for the files UI: scripted `files.*` answers, a
 * project of text files in memory (`files`), events pushed with `emit`.
 */
export const fakeApi = (handlers: Record<string, Handler> = {}) => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const openers = new Set<() => void>();
  /** The project's files: path → content (CRLF kept as written). */
  const files = new Map<string, string>();
  const versions = new Map<string, number>();
  const versionOf = (path: string): string => `v${versions.get(path) ?? 0}`;
  const touch = (path: string): void => void versions.set(path, (versions.get(path) ?? 0) + 1);

  const builtIn: Record<string, Handler> = {
    'uiState.get': () => ({ value: null }),
    'uiState.set': () => ({}),
    'files.watch': () => ({}),
    'files.read': (p) => {
      const path = p.path as string;
      const content = files.get(path);
      if (content === undefined) throw new RequestError(FILES_ERRORS.notFound, 'Not found');
      return {
        kind: 'text',
        content,
        version: versionOf(path),
        size: content.length,
        eol: content.includes('\r\n') ? 'crlf' : 'lf',
        lossy: false,
      } satisfies FileContent;
    },
    'files.write': (p) => {
      const path = p.path as string;
      const exists = files.has(path);
      const expected = p.version as string | null;
      if (expected === null ? exists : !exists || expected !== versionOf(path)) {
        throw new RequestError(FILES_ERRORS.changedOnDisk, 'Changed on disk');
      }
      files.set(path, p.content as string);
      touch(path);
      return { version: versionOf(path) };
    },
  };
  const all = { ...builtIn, ...handlers };
  const request = vi.fn(async (method: string, params: unknown) => {
    const h = all[method];
    if (!h) throw new RequestError('METHOD_NOT_FOUND', `No method ${method}`);
    return h(params as Record<string, unknown>);
  });
  const api = {
    status: 'open',
    request,
    on: (event: string, cb: (data: unknown) => void) => {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(cb);
      return () => set.delete(cb);
    },
    onOpen: (cb: () => void) => {
      openers.add(cb);
      return () => openers.delete(cb);
    },
    onReconnect: () => () => {},
    onStatus: () => () => {},
  } as unknown as Api;
  return {
    api,
    request,
    handlers: all,
    files,
    /** Writes a file as someone else would (Claude, an editor): its version changes. */
    change: (path: string, content: string | null): string | null => {
      if (content === null) {
        files.delete(path);
        return null;
      }
      files.set(path, content);
      touch(path);
      return versionOf(path);
    },
    versionOf,
    emit: (event: string, data: unknown) => {
      for (const cb of listeners.get(event) ?? []) cb(data);
    },
    reopen: () => {
      for (const cb of openers) cb();
    },
    calls: (method: string) =>
      request.mock.calls.filter((c) => c[0] === method).map((c) => c[1] as Record<string, unknown>),
  };
};

export type FakeApi = ReturnType<typeof fakeApi>;
