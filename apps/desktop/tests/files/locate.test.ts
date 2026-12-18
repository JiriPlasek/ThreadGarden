import { describe, expect, it } from 'vitest';
import { locate } from '../../src/lib/components/chat/files-context';
import { RequestError } from '../../src/lib/service/client';
import type { Api } from '../../src/lib/state/api';

/** A chat folder holding `files`; `asked` records each request. */
const folder = (files: string[]) => {
  const asked: [string, unknown][] = [];
  const api = {
    request: async (method: string, params: { path: string }) => {
      asked.push([method, params.path]);
      if (method === 'files.list') {
        const dir = params.path === '' ? '' : `${params.path}/`;
        const names = files.filter((f) => f.startsWith(dir)).map((f) => f.slice(dir.length));
        if (names.length === 0) throw new RequestError('NOT_FOUND', 'Not found');
        return {
          entries: names.map((n) => ({
            name: n.split('/')[0],
            kind: n.includes('/') ? 'folder' : 'file',
          })),
        };
      }
      if (method === 'files.resolve')
        return { matches: files.filter((f) => f.endsWith(`/${params.path}`)) };
      throw new Error(method);
    },
  } as unknown as Api;
  return { api, asked };
};

describe('locate with a fallback (a path from a process in a subfolder)', () => {
  it("opens the path from the process's folder when it's there", async () => {
    const { api } = folder(['apps/web/src/a.ts', 'src/a.ts']);
    expect(await locate(api, 's', 'apps/web/src/a.ts', true, 'src/a.ts')).toEqual({
      open: 'apps/web/src/a.ts',
    });
  });

  it("opens the path from the chat's folder when only that is there", async () => {
    const { api } = folder(['apps/web/src/a.ts']);
    expect(await locate(api, 's', 'apps/web/apps/web/src/a.ts', true, 'apps/web/src/a.ts')).toEqual(
      { open: 'apps/web/src/a.ts' },
    );
  });

  it('looks up the files ending the way it was written when neither is there', async () => {
    const { api, asked } = folder(['libs/x/src/a.ts']);
    expect(await locate(api, 's', 'apps/web/src/a.ts', true, 'src/a.ts')).toEqual({
      open: 'libs/x/src/a.ts',
    });
    expect(asked.at(-1)).toEqual(['files.resolve', 'src/a.ts']);
  });
});
