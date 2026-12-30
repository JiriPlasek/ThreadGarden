/**
 * `git.diff`: one file's change by hunk, always at git's default 3 lines of
 * context, with both sides' texts as git stores them (the index's and
 * HEAD's blobs, a commit's, or the file on disk) and their modes.
 *
 * Only a path that status lists or git tracks is served (in the index, in
 * HEAD, or untracked and not ignored); never `--no-index`. An untracked
 * file's diff is made here, as git would make it once the file is known: one
 * hunk adding every line.
 *
 * Hunks keep their bytes (`raw`) for `git.applyHunk`, which diffs the file
 * again and applies the hunk with the same id from that fresh patch.
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  FILE_TEXT_MAX,
  GIT_DIFF_HUNKS_MAX,
  GIT_ERRORS,
  type GitDiff,
  type GitHunk,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { zFields } from '../files/git.js';
import { isInside } from '../files/project-path.js';
import { parsePorcelain } from './status.js';
import { failure, type Repo } from './repo.js';

/** git's own test for binary: a NUL in the first 8000 bytes. */
const SNIFF_BYTES = 8000;
const NO_NEWLINE = '\\ No newline at end of file';

/** Every `git diff` here: unified, 3 lines, plain prefixes, no colours, tools or summaries. */
export const DIFF = [
  '-c',
  'diff.suppressBlankEmpty=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
  '--no-relative',
  '-U3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

export type RawHunk = GitHunk & {
  /** The hunk's bytes as git wrote them: its `@@` line and its lines, each ending in `\n`. */
  raw: Buffer;
};

/** What a patch's header says. */
type PatchHead = {
  oldMode?: string;
  newMode?: string;
  newFile: boolean;
  deleted: boolean;
  binary: boolean;
};

export type ParsedPatch = PatchHead & { hunks: RawHunk[] };

const hashOf = (lines: readonly string[]): string =>
  createHash('sha1').update(lines.join('\n')).digest('hex');

/** `buf`'s lines, split at `\n` only (a CRLF line keeps its `\r`); no empty last one. */
const linesOf = (buf: Buffer): Buffer[] => {
  const out: Buffer[] = [];
  let at = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, at);
    if (nl === -1) {
      if (at < buf.length) out.push(buf.subarray(at));
      return out;
    }
    out.push(buf.subarray(at, nl));
    at = nl + 1;
  }
};

const NL = Buffer.from('\n');
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** One file's patch from `git diff`: its header's facts and its hunks, bytes kept. */
export const parsePatch = (out: Buffer): ParsedPatch => {
  const head: PatchHead = { newFile: false, deleted: false, binary: false };
  const hunks: RawHunk[] = [];
  const lines = linesOf(out);
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i]!.toString('utf8');
    if (l.startsWith('@@ ')) break;
    let m: RegExpExecArray | null;
    if ((m = /^old mode (\d{6})$/.exec(l))) head.oldMode = m[1];
    else if ((m = /^new mode (\d{6})$/.exec(l))) head.newMode = m[1];
    else if ((m = /^new file mode (\d{6})$/.exec(l))) {
      head.newFile = true;
      head.newMode = m[1];
    } else if ((m = /^deleted file mode (\d{6})$/.exec(l))) {
      head.deleted = true;
      head.oldMode = m[1];
    } else if ((m = /^index [0-9a-f]+\.\.[0-9a-f]+ (\d{6})$/.exec(l))) {
      head.oldMode ??= m[1];
      head.newMode ??= m[1];
    } else if (l.startsWith('Binary files ') || l === 'GIT binary patch') head.binary = true;
  }
  while (i < lines.length) {
    const header = lines[i]!.toString('utf8');
    const m = HUNK_HEADER.exec(header);
    if (!m) break;
    const id = {
      oldStart: Number(m[1]),
      oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newLines: m[4] === undefined ? 1 : Number(m[4]),
    };
    const raw: Buffer[] = [lines[i]!, NL];
    const body: string[] = [];
    let oldLeft = id.oldLines;
    let newLeft = id.newLines;
    i++;
    while (i < lines.length) {
      const b = lines[i]!;
      const mark = b[0];
      // The hunk is whole: only a "no newline" mark may still follow.
      if (oldLeft <= 0 && newLeft <= 0 && mark !== 0x5c) break;
      if (mark === 0x20) {
        oldLeft--;
        newLeft--;
      } else if (mark === 0x2d) oldLeft--;
      else if (mark === 0x2b) newLeft--;
      else if (mark !== 0x5c) break;
      body.push(b.toString('utf8'));
      raw.push(b, NL);
      i++;
    }
    hunks.push({ id: { ...id, hash: hashOf(body) }, header, lines: body, raw: Buffer.concat(raw) });
  }
  return { ...head, hunks };
};

/** The hunk git would give for a new file's bytes (every line added). */
export const addedHunks = (bytes: Buffer): RawHunk[] => {
  const lines = linesOf(bytes);
  if (lines.length === 0) return [];
  const endsInNewline = bytes[bytes.length - 1] === 0x0a;
  const header = `@@ -0,0 +1${lines.length === 1 ? '' : `,${lines.length}`} @@`;
  const raw: Buffer[] = [Buffer.from(header), NL];
  const body: string[] = [];
  for (const l of lines) {
    body.push(`+${l.toString('utf8')}`);
    raw.push(Buffer.from('+'), l, NL);
  }
  if (!endsInNewline) {
    body.push(NO_NEWLINE);
    raw.push(Buffer.from(NO_NEWLINE), NL);
  }
  return [
    {
      id: { oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, hash: hashOf(body) },
      header,
      lines: body,
      raw: Buffer.concat(raw),
    },
  ];
};

/** Where `p` stands: in the index (stage 0, or conflicted), in HEAD, untracked. */
export type PathInfo = {
  /** Its mode in the index (stage 0); null when it isn't there. */
  index: string | null;
  /** Conflicted: its mode in "ours" (stage 2), or null. */
  unmerged: { ours: string | null } | null;
  untracked: boolean;
};

const unknown = (p: string): ServiceError =>
  new ServiceError(
    GIT_ERRORS.failed,
    `error: pathspec '${p}' did not match any file(s) known to git`,
  );

/** `p` in the index, and whether it is untracked (listed by status: not ignored). */
export const pathInfo = async (repo: Repo, p: string): Promise<PathInfo> => {
  const staged = zFields(await repo.git(['ls-files', '-z', '-s', '--', p]));
  let index: string | null = null;
  let unmerged: PathInfo['unmerged'] = null;
  for (const f of staged) {
    const tab = f.indexOf('\t');
    if (f.slice(tab + 1) !== p) continue;
    const [mode, , stage] = f.slice(0, tab).split(' ');
    if (stage === '0') index = mode ?? null;
    else {
      unmerged ??= { ours: null };
      if (stage === '2') unmerged.ours = mode ?? null;
    }
  }
  if (index !== null || unmerged !== null) return { index, unmerged, untracked: false };
  const others = zFields(
    await repo.git(['ls-files', '-z', '--others', '--exclude-standard', '--', p]),
  );
  const untracked = others.some((o) => o === p || o === `${p}/`);
  return { index, unmerged, untracked };
};

/** A tree's entry's mode (`git ls-tree`), null when it has none at `p`. */
const modeInTree = async (repo: Repo, tree: string | null, p: string): Promise<string | null> => {
  if (tree === null) return null;
  for (const f of zFields(await repo.git(['ls-tree', '-z', tree, '--', p]))) {
    const tab = f.indexOf('\t');
    if (f.slice(tab + 1) === p) return f.split(' ')[0] ?? null;
  }
  return null;
};

/** A blob's size (`cat-file -s`), null when there is none. */
const blobSize = async (repo: Repo, spec: string): Promise<number | null> => {
  try {
    return Number((await repo.text(['cat-file', '-s', spec])).trim());
  } catch {
    return null;
  }
};

const blobText = async (repo: Repo, spec: string): Promise<string | null> => {
  try {
    return (await repo.git(['cat-file', 'blob', spec])).toString('utf8');
  } catch {
    return null;
  }
};

/** A side that has a text: a file or a link (not a submodule). */
const textMode = (mode: string | null): boolean => mode !== null && mode !== '160000';

/** The file on disk at `p` (inside the top: its folder is checked), or null. */
const onDisk = async (
  repo: Repo,
  p: string,
): Promise<{ abs: string; size: number; link: boolean; file: boolean; exec: boolean } | null> => {
  const abs = path.join(repo.top, ...p.split('/'));
  const parent = await realpath(path.dirname(abs)).catch(() => null);
  if (parent === null || !isInside(repo.top, parent)) return null;
  const st = await lstat(abs).catch(() => null);
  if (!st) return null;
  return {
    abs,
    size: st.size,
    link: st.isSymbolicLink(),
    file: st.isFile(),
    exec: process.platform !== 'win32' && (st.mode & 0o111) !== 0,
  };
};

const diskText = async (d: {
  abs: string;
  link: boolean;
  file: boolean;
}): Promise<Buffer | null> => {
  if (d.link) return Buffer.from(await readlink(d.abs));
  if (!d.file) return null;
  return readFile(d.abs);
};

const binaryBytes = (b: Buffer): boolean => b.subarray(0, SNIFF_BYTES).includes(0);

/** A fresh diff with its hunks' bytes, and what the patch does to the file. */
export type FreshDiff = {
  diff: GitDiff;
  hunks: RawHunk[];
  /** The patch makes the file (`new file`), deletes it, or changes it. */
  kind: 'new' | 'deleted' | 'modify';
  /** An untracked file's diff, made here. */
  untracked: boolean;
};

const result = (
  p: string,
  o: {
    orig?: string;
    binary?: boolean;
    tooLarge?: boolean;
    oldMode: string | null;
    newMode: string | null;
    oldText?: string | null;
    newText?: string | null;
    hunks?: RawHunk[];
    kind?: FreshDiff['kind'];
    untracked?: boolean;
  },
): FreshDiff => {
  const all = o.hunks ?? [];
  const hunks = all.slice(0, GIT_DIFF_HUNKS_MAX);
  return {
    diff: {
      path: p,
      ...(o.orig === undefined ? {} : { orig: o.orig }),
      binary: o.binary ?? false,
      tooLarge: o.tooLarge ?? false,
      oldMode: o.oldMode,
      newMode: o.newMode,
      oldText: o.oldText ?? null,
      newText: o.newText ?? null,
      hunks: hunks.map(({ id, header, lines }) => ({ id, header, lines })),
      hunksTruncated: all.length > hunks.length,
    },
    hunks,
    kind: o.kind ?? 'modify',
    untracked: o.untracked ?? false,
  };
};

const tooBig = (n: number | null): boolean => n !== null && n > FILE_TEXT_MAX;

/** Puts a patch's facts and the sides' texts together. */
const fromPatch = async (
  p: string,
  patch: ParsedPatch,
  sides: {
    orig?: string;
    oldMode: string | null;
    newMode: string | null;
    oldText: () => Promise<string | null>;
    newText: () => Promise<string | null>;
  },
): Promise<FreshDiff> => {
  const oldMode = patch.newFile ? null : (patch.oldMode ?? sides.oldMode);
  const newMode = patch.deleted ? null : (patch.newMode ?? patch.oldMode ?? sides.newMode);
  const kind = patch.newFile ? 'new' : patch.deleted ? 'deleted' : 'modify';
  if (patch.binary) {
    return result(p, {
      ...(sides.orig === undefined ? {} : { orig: sides.orig }),
      oldMode,
      newMode,
      binary: true,
      kind,
    });
  }
  return result(p, {
    ...(sides.orig === undefined ? {} : { orig: sides.orig }),
    oldMode,
    newMode,
    oldText: textMode(oldMode) ? await sides.oldText() : null,
    newText: textMode(newMode) ? await sides.newText() : null,
    hunks: patch.hunks,
    kind,
  });
};

/** The unstaged change: the disk against the index (an untracked file against nothing). */
const unstaged = async (repo: Repo, p: string): Promise<FreshDiff> => {
  const info = await pathInfo(repo, p);
  if (info.untracked) {
    const d = await onDisk(repo, p);
    if (!d || (!d.file && !d.link))
      return result(p, { oldMode: null, newMode: null, untracked: true, kind: 'new' });
    const newMode = d.link ? '120000' : d.exec ? '100755' : '100644';
    if (tooBig(d.size)) {
      return result(p, { oldMode: null, newMode, tooLarge: true, untracked: true, kind: 'new' });
    }
    const bytes = (await diskText(d)) ?? Buffer.alloc(0);
    if (binaryBytes(bytes)) {
      return result(p, { oldMode: null, newMode, binary: true, untracked: true, kind: 'new' });
    }
    return result(p, {
      oldMode: null,
      newMode,
      newText: bytes.toString('utf8'),
      hunks: addedHunks(bytes),
      untracked: true,
      kind: 'new',
    });
  }
  const oldSpec = info.unmerged ? `:2:${p}` : `:${p}`;
  const baseMode = info.unmerged ? info.unmerged.ours : info.index;
  if (baseMode === null && !info.unmerged) {
    // Deleted in the index and not on disk: nothing unstaged. Known to HEAD, else unknown.
    if ((await modeInTree(repo, (await repo.revParse('HEAD')) ? 'HEAD' : null, p)) === null) {
      throw unknown(p);
    }
    return result(p, { oldMode: null, newMode: null });
  }
  const d = await onDisk(repo, p);
  if (tooBig(await blobSize(repo, oldSpec)) || tooBig(d?.size ?? null)) {
    return result(p, { oldMode: baseMode, newMode: d ? baseMode : null, tooLarge: true });
  }
  const patch = parsePatch(
    await repo.git([...DIFF, ...(info.unmerged ? ['--ours'] : []), '--', p]),
  );
  return fromPatch(p, patch, {
    oldMode: baseMode,
    newMode: baseMode,
    oldText: () => blobText(repo, oldSpec),
    newText: async () => {
      const bytes = d ? await diskText(d) : null;
      return bytes ? bytes.toString('utf8') : null;
    },
  });
};

/** A staged rename's (or copy's) earlier path, as status finds it. */
const stagedOrig = async (repo: Repo, p: string): Promise<string | undefined> => {
  const out = await repo.git(['status', '--porcelain=v2', '-z', '--untracked-files=no']);
  const e = parsePorcelain(out).entries.find((x) => x.path === p);
  return e && (e.index === 'renamed' || e.index === 'copied') ? e.orig : undefined;
};

/** The staged change: the index against HEAD (against nothing with no commits yet). */
const staged = async (repo: Repo, p: string): Promise<FreshDiff> => {
  const info = await pathInfo(repo, p);
  const headSha = await repo.revParse('HEAD');
  const tree = headSha ? 'HEAD' : null;
  const orig = await stagedOrig(repo, p);
  const from = orig ?? p;
  const oldMode = await modeInTree(repo, tree, from);
  if (info.index === null && !info.unmerged && oldMode === null) throw unknown(p);
  const newMode = info.index;
  const oldSpec = `HEAD:${from}`;
  if (
    tooBig(oldMode !== null ? await blobSize(repo, oldSpec) : null) ||
    tooBig(newMode !== null ? await blobSize(repo, `:${p}`) : null)
  ) {
    return result(p, { ...(orig ? { orig } : {}), oldMode, newMode, tooLarge: true });
  }
  const patch = parsePatch(
    await repo.git([...DIFF, '--cached', '-M', '--', p, ...(orig ? [orig] : [])]),
  );
  return fromPatch(p, patch, {
    ...(orig ? { orig } : {}),
    oldMode,
    newMode,
    oldText: () => blobText(repo, oldSpec),
    newText: () => blobText(repo, `:${p}`),
  });
};

/** A commit's change to `p` against its first parent (the first commit: against nothing). */
const ofCommit = async (repo: Repo, p: string, sha: string, orig?: string): Promise<FreshDiff> => {
  const full = await repo.revParse(`${sha}^{commit}`);
  if (!full) throw new ServiceError(GIT_ERRORS.failed, `fatal: bad object ${sha}`);
  const parents = (await repo.text(['rev-list', '--parents', '-n', '1', full])).trim().split(' ');
  const parent = parents[1] ?? null;
  const base =
    parent ?? (await repo.text(['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
  const from = orig ?? p;
  const oldMode = await modeInTree(repo, parent, from);
  const newMode = await modeInTree(repo, full, p);
  const oldSpec = `${parent}:${from}`;
  const newSpec = `${full}:${p}`;
  if (
    tooBig(oldMode !== null ? await blobSize(repo, oldSpec) : null) ||
    tooBig(newMode !== null ? await blobSize(repo, newSpec) : null)
  ) {
    return result(p, { ...(orig ? { orig } : {}), oldMode, newMode, tooLarge: true });
  }
  const patch = parsePatch(
    await repo.git([...DIFF, '-M', base, full, '--', p, ...(orig ? [orig] : [])]),
  );
  return fromPatch(p, patch, {
    ...(orig ? { orig } : {}),
    oldMode,
    newMode,
    oldText: () => blobText(repo, oldSpec),
    newText: () => blobText(repo, newSpec),
  });
};

export type DiffWhich = { staged?: boolean; commit?: string; orig?: string };

/** The diff as it is now, with its hunks' bytes (no lane: the caller holds one). */
export const freshDiff = async (repo: Repo, p: string, which: DiffWhich): Promise<FreshDiff> => {
  try {
    if (which.commit !== undefined) return await ofCommit(repo, p, which.commit, which.orig);
    return await (which.staged ? staged(repo, p) : unstaged(repo, p));
  } catch (err) {
    throw failure(err);
  }
};

/** `git.diff` (a read). */
export const readDiff = (repo: Repo, p: string, which: DiffWhich): Promise<GitDiff> =>
  repo.read(async () => (await freshDiff(repo, p, which)).diff);
