import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FILES_ERRORS, FILE_LIST_MAX } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { listFolder } from '../../src/files/listing.js';
import { ServiceError } from '../../src/errors.js';
import { hasGit, initRepo, put, tmpProject } from './helpers.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ServiceError) return err.code;
    throw err;
  }
  return 'resolved';
};

describe('listFolder', () => {
  it('lists folders first, then files, each by name, with sizes', async () => {
    const root = tmpProject();
    put(root, 'b.ts', 'bb');
    put(root, 'A.md', 'a');
    put(root, 'src/x.ts');
    put(root, 'lib/y.ts');
    const l = await listFolder(root, '');
    expect(l.path).toBe('');
    expect(l.truncated).toBe(false);
    expect(l.entries.map((e) => [e.name, e.kind])).toEqual([
      ['lib', 'folder'],
      ['src', 'folder'],
      ['A.md', 'file'],
      ['b.ts', 'file'],
    ]);
    expect(l.entries.find((e) => e.name === 'b.ts')).toMatchObject({ size: 2, ignored: false });
    expect(l.entries.find((e) => e.name === 'src')?.size).toBeUndefined();
    expect((await listFolder(root, 'src')).entries.map((e) => e.name)).toEqual(['x.ts']);
  });

  it('marks .git and node_modules ignored, outside a repo too', async () => {
    const root = tmpProject();
    put(root, 'node_modules/x/index.js');
    put(root, '.git/HEAD');
    put(root, 'a.ts');
    const l = await listFolder(root, '');
    const ignored = Object.fromEntries(l.entries.map((e) => [e.name, e.ignored]));
    expect(ignored).toEqual({ '.git': true, node_modules: true, 'a.ts': false });
  });

  it.skipIf(!hasGit)('marks what the .gitignore matches', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, '.gitignore', 'dist/\n*.log\n');
    put(root, 'dist/out.js');
    put(root, 'debug.log');
    put(root, 'src/a.ts');
    put(root, 'src/b.log');
    const top = await listFolder(root, '');
    expect(Object.fromEntries(top.entries.map((e) => [e.name, e.ignored]))).toEqual({
      '.git': true,
      dist: true,
      src: false,
      '.gitignore': false,
      'debug.log': true,
    });
    const src = await listFolder(root, 'src');
    expect(Object.fromEntries(src.entries.map((e) => [e.name, e.ignored]))).toEqual({
      'a.ts': false,
      'b.log': true,
    });
  });

  it('shows a symlink as a symlink', async (ctx) => {
    const root = tmpProject();
    const outside = tmpProject('tg-outside-');
    try {
      symlinkSync(
        outside,
        path.join(root, 'escape'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return ctx.skip();
    }
    const l = await listFolder(root, '');
    expect(l.entries).toEqual([expect.objectContaining({ name: 'escape', kind: 'symlink' })]);
    // Listing through it is outside the project.
    expect(await codeOf(listFolder(root, 'escape'))).toBe(FILES_ERRORS.outsideProject);
  });

  it('answers NOT_A_FOLDER for a file and NOT_FOUND for a missing folder', async () => {
    const root = tmpProject();
    put(root, 'a.ts');
    expect(await codeOf(listFolder(root, 'a.ts'))).toBe(FILES_ERRORS.notAFolder);
    expect(await codeOf(listFolder(root, 'nope'))).toBe(FILES_ERRORS.notFound);
  });

  // Review Focus 4: node_modules with 50k entries.
  it('cuts a huge folder at FILE_LIST_MAX entries, folders first', async () => {
    const root = tmpProject();
    const big = path.join(root, 'node_modules');
    mkdirSync(big);
    for (let i = 0; i < 20; i++) mkdirSync(path.join(big, `pkg-${String(i).padStart(2, '0')}`));
    // 50,000 files; fewer on Windows, whose runners make files slowly (still well past the cut).
    const files = process.platform === 'win32' ? 15_000 : 50_000;
    for (let i = 0; i < files; i++) writeFileSync(path.join(big, `f${i}.js`), '');
    const l = await listFolder(root, 'node_modules');
    expect(l.truncated).toBe(true);
    expect(l.entries).toHaveLength(FILE_LIST_MAX);
    expect(l.entries.slice(0, 20).every((e) => e.kind === 'folder')).toBe(true);
    expect(l.entries[20]?.kind).toBe('file');
  }, 120_000);
});
