import { readFileSync, readdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FILES_ERRORS, FILE_TEXT_MAX, type FileContent } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { readContent, writeContent } from '../../src/files/content.js';
import { ServiceError } from '../../src/errors.js';
import { put, tmpProject } from './helpers.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ServiceError) return err.code;
    throw err;
  }
  return 'resolved';
};

const text = (c: FileContent) => {
  if (c.kind !== 'text') throw new Error(`expected text, got ${c.kind}`);
  return c;
};

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('readContent', () => {
  it('reads UTF-8 text with its version, size and line ending', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'const a = 1;\nconst b = 2;\n');
    const c = text(await readContent(root, 'a.ts'));
    expect(c).toMatchObject({ content: 'const a = 1;\nconst b = 2;\n', eol: 'lf', lossy: false });
    expect(c.size).toBe(26);
    expect(c.version).toMatch(/^\d+(\.\d+)?:26:[0-9a-f]{8}$/);
  });

  it('keeps a BOM in the text, so a save writes it back', async () => {
    const root = tmpProject();
    put(root, 'bom.txt', Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]));
    const c = text(await readContent(root, 'bom.txt'));
    expect(c.content).toBe('﻿hi');
    await writeContent(root, 'bom.txt', '﻿ho', c.version);
    expect([...readFileSync(path.join(root, 'bom.txt'))]).toEqual([0xef, 0xbb, 0xbf, 0x68, 0x6f]);
  });

  // Review Focus 3.
  it('reports CRLF, and a file that is not UTF-8 as lossy', async () => {
    const root = tmpProject();
    put(root, 'win.txt', 'one\r\ntwo\r\n');
    expect(text(await readContent(root, 'win.txt'))).toMatchObject({
      eol: 'crlf',
      content: 'one\r\ntwo\r\n',
    });
    // "café" in Latin-1.
    put(root, 'latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const c = text(await readContent(root, 'latin1.txt'));
    expect(c.lossy).toBe(true);
    expect(c.content).toBe('caf�\n');
  });

  it('shows images as images and other binaries as binary', async () => {
    const root = tmpProject();
    put(root, 'logo.png', PNG);
    put(root, 'blob.bin', Buffer.from([0, 1, 2, 3, 0, 5]));
    put(root, 'icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const img = await readContent(root, 'logo.png');
    expect(img).toMatchObject({ kind: 'image', mime: 'image/png', size: PNG.length });
    expect(img.kind === 'image' && Buffer.from(img.base64, 'base64').equals(PNG)).toBe(true);
    expect(await readContent(root, 'blob.bin')).toMatchObject({ kind: 'binary', size: 6 });
    expect(await readContent(root, 'icon.svg')).toMatchObject({
      kind: 'image',
      mime: 'image/svg+xml',
    });
  });

  // Review Focus 4: a 40 MB log is refused, without reading it.
  it('answers TOO_LARGE for a file over the text limit', async () => {
    const root = tmpProject();
    const big = put(root, 'huge.log', '');
    truncateSync(big, 40 * 1024 * 1024);
    expect(await codeOf(readContent(root, 'huge.log'))).toBe(FILES_ERRORS.tooLarge);
    const edge = put(root, 'edge.txt', '');
    truncateSync(edge, FILE_TEXT_MAX + 1);
    expect(await codeOf(readContent(root, 'edge.txt'))).toBe(FILES_ERRORS.tooLarge);
  });

  it('answers NOT_A_FILE for a folder and NOT_FOUND for a missing file', async () => {
    const root = tmpProject();
    put(root, 'src/a.ts');
    expect(await codeOf(readContent(root, 'src'))).toBe(FILES_ERRORS.notAFile);
    expect(await codeOf(readContent(root, 'nope.ts'))).toBe(FILES_ERRORS.notFound);
  });
});

describe('writeContent', () => {
  it('saves over the version that was read and answers the new version', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'old\n');
    const read = text(await readContent(root, 'a.ts'));
    const { version } = await writeContent(root, 'a.ts', 'new\n', read.version);
    expect(readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe('new\n');
    expect(version).toBe(text(await readContent(root, 'a.ts')).version);
    expect(version).not.toBe(read.version);
    // No temp file is left behind.
    expect(readdirSync(root)).toEqual(['a.ts']);
  });

  // Review Focus 1: Claude edited the file after the user opened it.
  it('refuses CHANGED_ON_DISK when the file changed since it was read, and writes nothing', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'mine\n');
    const read = text(await readContent(root, 'a.ts'));
    writeFileSync(path.join(root, 'a.ts'), 'claude was here\n');
    expect(await codeOf(writeContent(root, 'a.ts', 'user edit\n', read.version))).toBe(
      FILES_ERRORS.changedOnDisk,
    );
    expect(readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe('claude was here\n');
  });

  it('lets only one of two saves of the same version through', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'base\n');
    const read = text(await readContent(root, 'a.ts'));
    const texts = ['from the desktop\n', 'from the phone\n'];
    const results = await Promise.allSettled(
      texts.map((t) => writeContent(root, 'a.ts', t, read.version)),
    );
    // Either may go first; the other is refused and the file holds the first one's text.
    const won = results.findIndex((r) => r.status === 'fulfilled');
    const lost = results.findIndex((r) => r.status === 'rejected');
    expect([won, lost].sort()).toEqual([0, 1]);
    expect((results[lost] as PromiseRejectedResult).reason).toMatchObject({
      code: FILES_ERRORS.changedOnDisk,
    });
    expect(readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe(texts[won]);
  });

  // Review Focus 1: Claude's edit lands between the version check and the rename.
  it('refuses CHANGED_ON_DISK when the file changes just before the new one is put in place', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'mine\n');
    const read = text(await readContent(root, 'a.ts'));
    const save = writeContent(root, 'a.ts', 'user edit\n', read.version, {
      beforePlace: async () => writeFileSync(file, 'claude, meanwhile\n'),
    });
    expect(await codeOf(save)).toBe(FILES_ERRORS.changedOnDisk);
    expect(readFileSync(file, 'utf8')).toBe('claude, meanwhile\n');
    expect(readdirSync(root)).toEqual(['a.ts']);
  });

  it('with version null, never replaces a file created meanwhile', async () => {
    const root = tmpProject();
    const file = path.join(root, 'new.ts');
    const save = writeContent(root, 'new.ts', 'from the user\n', null, {
      beforePlace: async () => writeFileSync(file, 'from claude\n'),
    });
    expect(await codeOf(save)).toBe(FILES_ERRORS.changedOnDisk);
    expect(readFileSync(file, 'utf8')).toBe('from claude\n');
    expect(readdirSync(root)).toEqual(['new.ts']);
  });

  it('refuses a change of the same size made within the same millisecond', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'aaaa\n');
    const read = text(await readContent(root, 'a.ts'));
    const { mtime } = statSync(file);
    writeFileSync(file, 'bbbb\n');
    // Same size and mtime: only the content hash tells them apart.
    const { utimesSync } = await import('node:fs');
    utimesSync(file, mtime, mtime);
    expect(await codeOf(writeContent(root, 'a.ts', 'cccc\n', read.version))).toBe(
      FILES_ERRORS.changedOnDisk,
    );
  });

  it('with version null, creates a new file and refuses when one exists', async () => {
    const root = tmpProject();
    put(root, 'src/.keep');
    await writeContent(root, 'src/new.ts', 'hello\n', null);
    expect(readFileSync(path.join(root, 'src', 'new.ts'), 'utf8')).toBe('hello\n');
    expect(await codeOf(writeContent(root, 'src/new.ts', 'again\n', null))).toBe(
      FILES_ERRORS.changedOnDisk,
    );
  });

  it('refuses a stale version when the file was deleted meanwhile', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'x\n');
    const read = text(await readContent(root, 'a.ts'));
    const { rmSync } = await import('node:fs');
    rmSync(path.join(root, 'a.ts'));
    expect(await codeOf(writeContent(root, 'a.ts', 'y\n', read.version))).toBe(
      FILES_ERRORS.changedOnDisk,
    );
  });

  // Review Focus 3: a CRLF file saved after an edit stays CRLF.
  it('keeps CRLF: content sent with CRLF is written as is', async () => {
    const root = tmpProject();
    put(root, 'win.txt', 'one\r\ntwo\r\n');
    const read = text(await readContent(root, 'win.txt'));
    await writeContent(root, 'win.txt', 'one\r\nTWO\r\nthree\r\n', read.version);
    expect(readFileSync(path.join(root, 'win.txt'), 'utf8')).toBe('one\r\nTWO\r\nthree\r\n');
  });

  it('keeps CRLF even when a client sends LF for a CRLF file', async () => {
    const root = tmpProject();
    put(root, 'win.txt', 'one\r\ntwo\r\n');
    const read = text(await readContent(root, 'win.txt'));
    await writeContent(root, 'win.txt', 'one\nTWO\n', read.version);
    expect(readFileSync(path.join(root, 'win.txt'), 'utf8')).toBe('one\r\nTWO\r\n');
    const again = text(await readContent(root, 'win.txt'));
    expect(again.eol).toBe('crlf');
  });

  // Review Focus 3: a Latin-1 file can't be saved (its bytes would be lost).
  it('refuses to save over a file that is not UTF-8 text', async () => {
    const root = tmpProject();
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    put(root, 'latin1.txt', latin);
    const read = text(await readContent(root, 'latin1.txt'));
    expect(await codeOf(writeContent(root, 'latin1.txt', 'cafe\n', read.version))).toBe(
      FILES_ERRORS.permission,
    );
    expect(readFileSync(path.join(root, 'latin1.txt')).equals(latin)).toBe(true);
    put(root, 'blob.bin', Buffer.from([0, 1, 2]));
    const bin = await readContent(root, 'blob.bin');
    expect(await codeOf(writeContent(root, 'blob.bin', 'x', bin.version))).toBe(
      FILES_ERRORS.permission,
    );
  });

  it('refuses content over the text limit', async () => {
    const root = tmpProject();
    // 2 MB of a 3-byte character: under the schema's character limit, over the byte limit.
    const content = '€'.repeat(2 * 1024 * 1024);
    expect(await codeOf(writeContent(root, 'big.txt', content, null))).toBe(FILES_ERRORS.tooLarge);
  });

  it('refuses to write over a folder', async () => {
    const root = tmpProject();
    put(root, 'src/a.ts');
    expect(await codeOf(writeContent(root, 'src', 'x', null))).toBe(FILES_ERRORS.notAFile);
  });

  it('keeps the file mode on POSIX', async (ctx) => {
    if (process.platform === 'win32') return ctx.skip();
    const root = tmpProject();
    const file = put(root, 'run.sh', '#!/bin/sh\n');
    const { chmodSync } = await import('node:fs');
    chmodSync(file, 0o755);
    const read = text(await readContent(root, 'run.sh'));
    await writeContent(root, 'run.sh', '#!/bin/sh\necho hi\n', read.version);
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });
});
