/**
 * `files.read` and `files.write`: a file of a chat's project as text, an
 * image or a binary note, and saving text over the version that was read.
 *
 * A version is `<mtimeMs>:<size>:<sha1, 8 hex>`, opaque to clients. A save
 * compares the size and hash parts (the content): a file touched without a
 * change is not "changed on disk", one changed within the same millisecond
 * and at the same size still is.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, copyFile, link, open, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FILES_ERRORS,
  FILE_IMAGE_MAX,
  FILE_TEXT_MAX,
  type FileContent,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { replaceFile } from '../replace-file.js';
import { fsFailure, resolveInProject } from './project-path.js';

type ImageMime = Extract<FileContent, { kind: 'image' }>['mime'];
const IMAGE_MIME: Record<string, ImageMime> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};
/** How much of a file is looked at for a NUL byte (git's heuristic for binary). */
const SNIFF_BYTES = 8000;

export const imageMimeOf = (rel: string): ImageMime | undefined =>
  IMAGE_MIME[path.extname(rel).toLowerCase()];

export const versionOf = (data: Buffer, mtimeMs: number): string =>
  `${mtimeMs}:${data.length}:${createHash('sha1').update(data).digest('hex').slice(0, 8)}`;

/** The content part of a version (size and hash). */
const contentPart = (version: string): string => version.slice(version.indexOf(':') + 1);

export type Decoded =
  { kind: 'binary' } | { kind: 'text'; content: string; lossy: boolean; eol: 'lf' | 'crlf' };

/** A file's line ending: CRLF when most of its line breaks are. */
export const eolOf = (text: string): 'lf' | 'crlf' => {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? 'crlf' : 'lf';
};

/**
 * Text (UTF-8; a BOM is kept in the text so a save writes it back), text
 * that isn't valid UTF-8 (`lossy`: replacement characters), or binary (a
 * NUL near the start).
 */
export const decode = (data: Buffer): Decoded => {
  if (data.subarray(0, SNIFF_BYTES).includes(0)) return { kind: 'binary' };
  let content: string;
  let lossy = false;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data);
    lossy = true;
  }
  return { kind: 'text', content, lossy, eol: eolOf(content) };
};

const tooLarge = (rel: string): ServiceError =>
  new ServiceError(FILES_ERRORS.tooLarge, `${rel} is too large to open here`);
const notAFile = (rel: string): ServiceError =>
  new ServiceError(FILES_ERRORS.notAFile, `${rel || 'This'} is not a file`);

/**
 * Reads a regular file of at most `limit` bytes, with its version. A FIFO or
 * device is refused before it is opened (reading one could wait forever).
 */
const readSmall = async (
  abs: string,
  rel: string,
  limit: number,
): Promise<{ data: Buffer; version: string; stats: Stats }> => {
  const first = await stat(abs).catch((err: unknown) => {
    throw fsFailure(err, rel);
  });
  if (!first.isFile()) throw notAFile(rel);
  if (first.size > limit) throw tooLarge(rel);
  const handle = await open(abs, 'r').catch((err: unknown) => {
    throw fsFailure(err, rel);
  });
  try {
    const s = await handle.stat();
    if (s.size > limit) throw tooLarge(rel);
    const data = await handle.readFile();
    if (data.length > limit) throw tooLarge(rel);
    return { data, version: versionOf(data, s.mtimeMs), stats: s };
  } catch (err) {
    throw fsFailure(err, rel);
  } finally {
    await handle.close().catch(() => {});
  }
};

export const readContent = async (cwd: string, rel: string): Promise<FileContent> => {
  const at = await resolveInProject(cwd, rel);
  const mime = imageMimeOf(at.rel);
  const { data, version } = await readSmall(at.abs, at.rel, mime ? FILE_IMAGE_MAX : FILE_TEXT_MAX);
  if (mime)
    return { kind: 'image', mime, base64: data.toString('base64'), version, size: data.length };
  const decoded = decode(data);
  if (decoded.kind === 'binary') return { kind: 'binary', version, size: data.length };
  return {
    kind: 'text',
    content: decoded.content,
    version,
    size: data.length,
    eol: decoded.eol,
    lossy: decoded.lossy,
  };
};

/**
 * The current version of a file, null when it is not there (or not a
 * regular file); for change notices. When its time and size are those of
 * `previous`, that is kept without reading the file again. Past
 * `FILE_IMAGE_MAX` the time and size alone make the version.
 */
export const currentVersion = async (
  abs: string,
  previous?: string | null,
): Promise<string | null> => {
  const s = await stat(abs).catch(() => null);
  if (!s?.isFile()) return null;
  if (previous?.startsWith(`${s.mtimeMs}:${s.size}:`)) return previous;
  if (s.size > FILE_IMAGE_MAX) return `${s.mtimeMs}:${s.size}:large`;
  const handle = await open(abs, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const t = await handle.stat();
    return versionOf(await handle.readFile(), t.mtimeMs);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
};

const changedOnDisk = (rel: string, why: string): ServiceError =>
  new ServiceError(FILES_ERRORS.changedOnDisk, `${rel} ${why}`);

/** Saves under way, by file: one at a time, so two saves of one version can't both pass. */
const saving = new Map<string, Promise<unknown>>();
const oneAtATime = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const before = saving.get(key) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.catch(() => {});
  saving.set(key, tail);
  try {
    return await run;
  } finally {
    if (saving.get(key) === tail) saving.delete(key);
  }
};

/** Tests: a step between writing the temporary file and putting it in place. */
export type SaveHooks = { beforePlace?(): Promise<void> };

/**
 * Saves `content` to `rel` when the file is still at `version` (null: when
 * it doesn't exist). Written to a temporary file in the same folder and
 * renamed over the file (Windows: retried while another program holds it).
 * A CRLF file stays CRLF even when the text came with LF only. A file that
 * isn't UTF-8 text is never saved over: its bytes would be lost.
 *
 * Another program (the chat's agent) may write the file meanwhile: right
 * before the rename the file is looked at again (time, size, inode), and a
 * new file is put in place only if none appeared (a hard link, or an
 * exclusive copy where links aren't supported). What is left is the moment
 * between that last look and the rename, which no portable call closes.
 */
export const writeContent = async (
  cwd: string,
  rel: string,
  content: string,
  version: string | null,
  hooks: SaveHooks = {},
): Promise<{ version: string }> => {
  if (Buffer.byteLength(content, 'utf8') > FILE_TEXT_MAX) throw tooLarge(rel);
  const at = await resolveInProject(cwd, rel, { allowMissing: true });
  const key = process.platform === 'win32' ? at.abs.toLowerCase() : at.abs;
  return oneAtATime(key, () => save(at.abs, at.rel, content, version, hooks));
};

const sameFile = (a: Stats, b: Stats): boolean =>
  a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;

/** Puts the new file `tmp` at `abs` only when nothing is there; `tmp` stays. */
const placeNew = async (tmp: string, abs: string, rel: string): Promise<void> => {
  const exists = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'EEXIST';
  try {
    await link(tmp, abs);
    return;
  } catch (err) {
    if (exists(err)) throw changedOnDisk(rel, 'was created meanwhile');
  }
  // No hard links on this disk (FAT, some network shares): an exclusive copy.
  await copyFile(tmp, abs, constants.COPYFILE_EXCL).catch((err: unknown) => {
    if (exists(err)) throw changedOnDisk(rel, 'was created meanwhile');
    throw err;
  });
};

const save = async (
  abs: string,
  rel: string,
  content: string,
  version: string | null,
  hooks: SaveHooks,
): Promise<{ version: string }> => {
  let text = content;
  let mode: number | undefined;
  /** The file as it was when its version was checked. */
  let checked: Stats | undefined;
  // Looked at again here: it may have come or gone since the path was resolved.
  const kind = await stat(abs).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw fsFailure(err, rel);
  });
  if (kind) {
    if (!kind.isFile()) throw notAFile(rel);
    if (version === null) throw changedOnDisk(rel, 'was created meanwhile');
    const current = await readSmall(abs, rel, FILE_TEXT_MAX).catch((err: unknown) => {
      // A file grown past the limit can't be the version that was read.
      if (err instanceof ServiceError && err.code === FILES_ERRORS.tooLarge) {
        throw changedOnDisk(rel, 'changed on disk');
      }
      throw err;
    });
    if (contentPart(current.version) !== contentPart(version)) {
      throw changedOnDisk(rel, 'changed on disk');
    }
    const decoded = decode(current.data);
    if (decoded.kind === 'binary' || decoded.lossy) {
      throw new ServiceError(
        FILES_ERRORS.permission,
        `${rel} is not UTF-8 text, so it can't be saved here`,
      );
    }
    if (decoded.eol === 'crlf' && !text.includes('\r\n')) text = text.replace(/\n/g, '\r\n');
    mode = kind.mode;
    checked = current.stats;
  } else if (version !== null) {
    throw changedOnDisk(rel, 'was deleted');
  }
  const data = Buffer.from(text, 'utf8');
  if (data.length > FILE_TEXT_MAX) throw tooLarge(rel);

  const tmp = path.join(
    path.dirname(abs),
    `.${path.basename(abs)}.tg-${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await writeFile(tmp, data, { flag: 'wx' });
    // Windows only knows read-only, and a read-only file can't be replaced anyway.
    if (mode !== undefined && process.platform !== 'win32') await chmod(tmp, mode & 0o7777);
    await hooks.beforePlace?.();
    if (checked) {
      const now = await stat(abs).catch(() => null);
      if (!now || !sameFile(now, checked)) throw changedOnDisk(rel, 'changed on disk');
      await replaceFile(tmp, abs);
    } else {
      await placeNew(tmp, abs, rel);
      await unlink(tmp).catch(() => {});
    }
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw fsFailure(err, rel);
  }
  const written = await stat(abs).catch((err: unknown) => {
    throw fsFailure(err, rel);
  });
  return { version: versionOf(data, written.mtimeMs) };
};
