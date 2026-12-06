/**
 * `files.format` (format on save): a file's text formatted by the project's
 * own tools, without writing anything. Design:
 * docs/superpowers/specs/2026-12-04-editor-groups-design.md, "Format on save".
 *
 * Which tools run follows the project, looked for from the file's folder up
 * to the chat's folder (the nearest config wins):
 * - JS, TS, JSON, CSS, HTML, Markdown, YAML, Svelte, Vue: Biome
 *   (`biome.json(c)`), dprint (`dprint.json`) or Prettier (a Prettier config
 *   or a `prettier` key in `package.json`); then `eslint --fix` when the
 *   project has an ESLint config and ESLint lints the file type (also with no
 *   formatter).
 * - Python: Ruff (`ruff.toml`, `[tool.ruff]`), else Black (`[tool.black]`).
 * - Rust: rustfmt, with the nearest `Cargo.toml`'s edition. Go: gofmt.
 *
 * Only copies already installed run, never a download (`npx`): node tools
 * from `node_modules` with this process's node and the package's own bin
 * script (never a `.bin` shim, which is a `.cmd` on Windows); Ruff and Black
 * from the project's `.venv`, else PATH; rustfmt and gofmt from PATH (rustup
 * told not to install a toolchain). `node_modules` is looked for up from the
 * config's folder only as far as the project goes: the top of the git work
 * tree as git says (a monorepo's hoisted packages; git refuses a repo someone
 * else owns), else the chat's folder; only in folders the user owns (POSIX),
 * never a disk's root or above the home folder, where anyone could plant a
 * package (a `C:\node_modules`, a `/tmp/node_modules`). Programs always run by full
 * path: a bare name with a project folder as cwd would run a program from
 * that folder on Windows. One exception to "never a download": dprint fetches
 * the plugins its config lists by URL the first time (its cache can't be
 * checked from outside reliably); the time limit still holds.
 *
 * The text goes in on stdin and comes back on stdout; each tool has a time
 * limit (its process tree is killed then) and an output limit, and its line
 * endings are put back to the file's. A failure is `FORMAT_FAILED` with the
 * tool's first error line; a later tool failing (ESLint after Prettier)
 * keeps the earlier tools' text and says why in `note`. Running the project's tools runs project code on
 * this machine; the chat's agent can already do that, so this adds no reach.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FILES_ERRORS, FILE_TEXT_MAX, type FileFormatResult } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { gitWith, type Git } from '../power/push-check.js';
import { findOnPath } from '../which.js';
import { isInside, resolveInProject } from './project-path.js';

/** How long one tool may take. */
export const FORMAT_TIMEOUT_MS = 10_000;
/** How many formats run at once on this machine; the rest wait their turn. */
export const FORMAT_RUNNING_MAX = 2;
/**
 * How long a format may wait for its turn; then it's skipped. The app gives
 * up at 25 s (`FORMAT_WAIT_MS`) and saves unformatted: past this, nobody
 * waits for the answer.
 */
export const FORMAT_QUEUE_WAIT_MS = 20_000;
/**
 * git finding the work tree's top (instant when it works). With it, a
 * formatter and ESLint at 10 s each, a format takes at most 23 s, inside the
 * app's 25 s.
 */
const GIT_TIMEOUT_MS = 3_000;
const formatGit: Git = gitWith(undefined, GIT_TIMEOUT_MS);
/** ESLint answers in JSON: the fixed text, escaped, plus its messages. */
const ESLINT_MAX_BYTES = 3 * FILE_TEXT_MAX + 1024 * 1024;
/** After a tool exits, how long its output may take to close (a child of it may hold it). */
const CLOSE_GRACE_MS = 1_000;
/** The largest config file read (package.json, pyproject.toml, Cargo.toml). */
const CONFIG_MAX_BYTES = 1024 * 1024;

export type FormatOptions = {
  /** Per tool (default `FORMAT_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** The node that runs node tools (default: this process's, the bundled one in releases). */
  node?: string;
  /** PATH and the tools' environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Tests: how a native program (Ruff, rustfmt, …) is started; default: directly. */
  launch?: (program: string, args: string[]) => { file: string; args: string[] };
  /** Tests: whether a folder is the user's own (default `ownedByMe`). */
  ownedByMe?: (dir: string) => Promise<boolean>;
  /** Tests: how git runs (default: by full path, 3 s limit). */
  git?: Git;
  /** Tests: how long it may wait for its turn (default `FORMAT_QUEUE_WAIT_MS`). */
  queueWaitMs?: number;
};

/** Where node tools are looked for: whose folders count, and git to find the repo. */
type Lookup = { owned: (dir: string) => Promise<boolean>; git: Git };

const JS_FAMILY = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.json', '.jsonc', '.json5', '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte',
  '.astro', '.md', '.markdown', '.mdx', '.yaml', '.yml', '.graphql', '.gql', '.hbs', '.handlebars',
]); // prettier-ignore
/** What Biome formats (it refuses the rest). */
const BIOME_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.json', '.jsonc', '.css', '.graphql', '.gql',
]); // prettier-ignore
/** What ESLint lints (with the project's plugins for the last three). */
const ESLINT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro',
]); // prettier-ignore
const PYTHON_EXTS = new Set(['.py', '.pyi']);

const BIOME_CONFIGS = ['biome.json', 'biome.jsonc'];
const DPRINT_CONFIGS = ['dprint.json', '.dprint.json', 'dprint.jsonc', '.dprint.jsonc'];
const PRETTIER_CONFIGS = [
  '.prettierrc',
  ...['json', 'json5', 'yaml', 'yml', 'toml', 'js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map(
    (e) => `.prettierrc.${e}`,
  ),
  ...['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map((e) => `prettier.config.${e}`),
];
const ESLINT_FLAT = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map((e) => `eslint.config.${e}`);
const ESLINT_LEGACY = [
  '.eslintrc',
  ...['js', 'cjs', 'yaml', 'yml', 'json'].map((e) => `.eslintrc.${e}`),
];

/** One tool to run on the text. */
type Step = {
  name: string;
  file: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** `eslint`: the answer is ESLint's JSON report. */
  answer: 'stdout' | 'eslint';
  maxBytes: number;
  /** Set up but not installed: running it fails with this. */
  missing?: string;
};

/** A step's run said "not for this file" (Prettier without a parser): skipped, not a failure. */
const NOT_APPLICABLE: Record<string, RegExp> = {
  prettier: /No parser could be inferred/i,
  dprint: /No plugin found/i,
};

const failed = (message: string): ServiceError =>
  new ServiceError(FILES_ERRORS.formatFailed, message);

const notInstalledText = (tool: string, where: string): string =>
  `${tool} is set up in this project but isn't installed (${where}).`;

const notInstalled = (tool: string, where: string): ServiceError =>
  failed(notInstalledText(tool, where));

/** A step for a tool that is set up but not installed: it fails when its turn comes. */
const missingStep = (name: string, message: string): Step => ({
  name,
  file: '',
  args: [],
  cwd: '',
  answer: 'stdout',
  maxBytes: 0,
  missing: message,
});

/** A folder's entry names (none when it can't be read). */
const namesIn = async (dir: string): Promise<Set<string>> =>
  new Set(await readdir(dir).catch(() => [] as string[]));

const readSmallText = async (file: string): Promise<string | null> => {
  try {
    const s = await stat(file);
    if (!s.isFile() || s.size > CONFIG_MAX_BYTES) return null;
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
};

const readJson = async (file: string): Promise<Record<string, unknown> | null> => {
  const text = await readSmallText(file);
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** `from` and its parents up to `root` (both real paths, `from` inside `root`), nearest first. */
export const foldersUp = (from: string, root: string): string[] => {
  const out: string[] = [];
  let dir = from;
  while (isInside(root, dir)) {
    out.push(dir);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
};

/** A disk's root, or a folder the home folder is inside (`/home`, `C:\Users`): anyone's. */
const sharedFolder = (dir: string, home: string): boolean =>
  path.dirname(dir) === dir || (isInside(dir, home) && !isInside(home, dir));

/** Whether `dir` is the user's own: this user owns it (POSIX; on Windows, always). */
export const ownedByMe = async (dir: string): Promise<boolean> => {
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  const s = await stat(dir).catch(() => null);
  return s !== null && s.uid === uid;
};

/**
 * The top of the git work tree the chat's folder `root` is in, as git says;
 * else `root`. A `.git` alone is no proof: anyone may put one in `/tmp`. git
 * refuses a repo someone else owns, and `-c safe.directory=` empties the
 * list of repos the user said to take anyway (`safe.directory=*` is common):
 * the empty value resets it since git 2.35.2, where `safe.directory` began;
 * an older git takes any repo, and the owner check below still holds on POSIX.
 * `noGit`: git isn't installed.
 */
const projectTop = async (root: string, git: Git): Promise<{ top: string; noGit: boolean }> => {
  try {
    const args = ['-c', 'safe.directory=', 'rev-parse', '--show-toplevel'];
    const out = (await git(args, root)).trim();
    if (!out) return { top: root, noGit: false };
    const top = await realpath(path.resolve(out));
    return { top: isInside(top, root) ? top : root, noGit: false };
  } catch (err) {
    const noGit = err instanceof Error && /not installed/.test(err.message);
    return { top: root, noGit };
  }
};

/**
 * The folders `node_modules` may come from for a config in `from` (inside
 * the chat's folder, which `top` holds), nearest first: up to `top`, only
 * the user's own, never a disk's root or a folder above the home folder.
 */
const nodeFolders = async (
  from: string,
  top: string,
  home: string,
  owned: (dir: string) => Promise<boolean>,
): Promise<string[]> => {
  const out: string[] = [];
  for (const dir of foldersUp(from, top)) {
    if (!sharedFolder(dir, home) && (await owned(dir))) out.push(dir);
  }
  return out;
};

/** The home folder's real path (where nothing above it is the user's own). */
const homeFolder = async (): Promise<string> => {
  const home = os.homedir();
  return realpath(home).catch(() => home);
};

/** How project code is looked for: whose folders count, and git to find the repo (tests). */
export type ProjectLookup = { ownedByMe?: (dir: string) => Promise<boolean>; git?: Git };

/**
 * Where project code may be loaded from for a file in `from` (a real path
 * inside the chat's folder `root`), by format on save's rules: `top` is the
 * git work tree's top as git says (`safe.directory=` reset), else `root`;
 * `folders` are the folders from `from` up to `top` whose `node_modules`
 * count, nearest first (the user's own, never a disk's root or above home).
 * Go to definition loads the project's TypeScript by the same rules.
 */
export const projectCodeFolders = async (
  from: string,
  root: string,
  o: ProjectLookup = {},
): Promise<{ top: string; folders: string[]; noGit: boolean }> => {
  const home = await homeFolder();
  const { top, noGit } = await projectTop(root, o.git ?? formatGit);
  return { top, noGit, folders: await nodeFolders(from, top, home, o.ownedByMe ?? ownedByMe) };
};

type NodePackage = { dir: string; bin: string; version: string };

/** The installed package `name` (in `node_modules` of one of `folders`) and its bin script `binName`. */
const findNodePackage = async (
  folders: string[],
  name: string,
  binName: string,
): Promise<NodePackage | null> => {
  for (const dir of folders) {
    const pkgDir = path.join(dir, 'node_modules', ...name.split('/'));
    const pkg = await readJson(path.join(pkgDir, 'package.json'));
    if (!pkg) continue;
    const bin = pkg.bin;
    const rel =
      typeof bin === 'string'
        ? bin
        : bin && typeof bin === 'object'
          ? ((bin as Record<string, unknown>)[binName] ?? Object.values(bin)[0])
          : undefined;
    if (typeof rel !== 'string') return null;
    const file = path.resolve(pkgDir, rel);
    // A bin is the package's own script, never somewhere else.
    if (!isInside(pkgDir, file) || file === pkgDir) return null;
    const s = await stat(file).catch(() => null);
    if (!s?.isFile()) return null;
    return { dir: pkgDir, bin: file, version: typeof pkg.version === 'string' ? pkg.version : '' };
  }
  return null;
};

const major = (version: string): number => Number.parseInt(version, 10) || 0;

type Found = { tool: 'biome' | 'dprint' | 'prettier'; dir: string };
type EslintFound = { dir: string; flat: boolean };

/** The steps for a JS-family file: its formatter, then ESLint. */
const jsSteps = async (
  abs: string,
  dirs: string[],
  ext: string,
  node: string,
  root: string,
  lookup: Lookup,
): Promise<Step[]> => {
  let formatter: Found | null = null;
  let eslint: EslintFound | null = null;
  /** The nearest `.prettierignore`: Prettier reads it from its working folder. */
  let prettierIgnore: string | null = null;
  for (const dir of dirs) {
    const names = await namesIn(dir);
    const has = (list: string[]): boolean => list.some((n) => names.has(n));
    const pkg = names.has('package.json') ? await readJson(path.join(dir, 'package.json')) : null;
    if (names.has('.prettierignore')) prettierIgnore ??= dir;
    if (!formatter) {
      if (BIOME_EXTS.has(ext) && has(BIOME_CONFIGS)) formatter = { tool: 'biome', dir };
      else if (has(DPRINT_CONFIGS)) formatter = { tool: 'dprint', dir };
      else if (has(PRETTIER_CONFIGS) || (pkg && pkg.prettier !== undefined))
        formatter = { tool: 'prettier', dir };
    }
    if (!eslint && ESLINT_EXTS.has(ext)) {
      if (has(ESLINT_FLAT)) eslint = { dir, flat: true };
      else if (has(ESLINT_LEGACY) || (pkg && pkg.eslintConfig !== undefined))
        eslint = { dir, flat: false };
    }
  }

  const steps: Step[] = [];
  if (!formatter && !eslint) return steps;
  const home = await homeFolder();
  const { top, noGit } = await projectTop(root, lookup.git);
  const searched = noGit ? "; git isn't installed, so only the chat's folder was searched" : '';
  if (formatter) {
    const spec = {
      biome: { pkg: '@biomejs/biome', bin: 'biome', label: 'Biome' },
      dprint: { pkg: 'dprint', bin: 'dprint', label: 'dprint' },
      prettier: { pkg: 'prettier', bin: 'prettier', label: 'Prettier' },
    }[formatter.tool];
    const found = await findNodePackage(
      await nodeFolders(formatter.dir, top, home, lookup.owned),
      spec.pkg,
      spec.bin,
    );
    if (!found) throw notInstalled(spec.label, `no node_modules/${spec.pkg}${searched}`);
    const args = {
      biome: ['format', `--stdin-file-path=${abs}`],
      dprint: ['fmt', '--stdin', abs],
      prettier: ['--stdin-filepath', abs],
    }[formatter.tool];
    const cwd =
      formatter.tool === 'prettier' && prettierIgnore && isInside(prettierIgnore, formatter.dir)
        ? prettierIgnore
        : formatter.dir;
    steps.push({
      name: formatter.tool,
      file: node,
      args: [found.bin, ...args],
      cwd,
      answer: 'stdout',
      maxBytes: FILE_TEXT_MAX,
    });
  }
  if (eslint) {
    const found = await findNodePackage(
      await nodeFolders(eslint.dir, top, home, lookup.owned),
      'eslint',
      'eslint',
    );
    if (!found) {
      // After a formatter that is there, the formatter still runs.
      steps.push(
        missingStep('eslint', notInstalledText('ESLint', `no node_modules/eslint${searched}`)),
      );
      return steps;
    }
    const v = major(found.version);
    // ESLint 8 reads a flat config only when told; 9 reads a legacy one only when told.
    const flatEnv =
      eslint.flat && v > 0 && v < 9 ? 'true' : !eslint.flat && v === 9 ? 'false' : null;
    steps.push({
      name: 'eslint',
      file: node,
      args: [found.bin, '--stdin', '--stdin-filename', abs, '--fix-dry-run', '--format', 'json'],
      cwd: eslint.dir,
      ...(flatEnv ? { env: { ESLINT_USE_FLAT_CONFIG: flatEnv } } : {}),
      answer: 'eslint',
      maxBytes: ESLINT_MAX_BYTES,
    });
  }
  return steps;
};

/** A program on PATH by its full path (`.exe` only on Windows: a `.cmd` needs a shell). */
const onPath = (name: string, env: NodeJS.ProcessEnv): string | undefined =>
  findOnPath(name, { env, exts: ['.exe'] });

const pythonSteps = async (
  abs: string,
  dirs: string[],
  env: NodeJS.ProcessEnv,
): Promise<Step[]> => {
  let found: { tool: 'ruff' | 'black'; dir: string } | null = null;
  for (const dir of dirs) {
    const names = await namesIn(dir);
    if (names.has('ruff.toml') || names.has('.ruff.toml')) {
      found = { tool: 'ruff', dir };
      break;
    }
    if (names.has('pyproject.toml')) {
      const text = (await readSmallText(path.join(dir, 'pyproject.toml'))) ?? '';
      if (/^\s*\[tool\.ruff[.\]]/m.test(text)) {
        found = { tool: 'ruff', dir };
        break;
      }
      if (/^\s*\[tool\.black\]/m.test(text)) {
        found = { tool: 'black', dir };
        break;
      }
    }
  }
  if (!found) return [];
  const win = process.platform === 'win32';
  let program: string | undefined;
  for (const dir of dirs) {
    for (const venv of ['.venv', 'venv']) {
      const candidate = win
        ? path.join(dir, venv, 'Scripts', `${found.tool}.exe`)
        : path.join(dir, venv, 'bin', found.tool);
      if ((await stat(candidate).catch(() => null))?.isFile()) {
        program = candidate;
        break;
      }
    }
    if (program) break;
  }
  program ??= onPath(found.tool, env);
  const label = found.tool === 'ruff' ? 'Ruff' : 'Black';
  if (!program) throw notInstalled(label, 'not in .venv or on PATH');
  const args =
    found.tool === 'ruff'
      ? ['format', '--force-exclude', '--stdin-filename', abs]
      : ['--quiet', '--stdin-filename', abs, '-'];
  return [
    {
      name: found.tool,
      file: program,
      args,
      cwd: found.dir,
      answer: 'stdout',
      maxBytes: FILE_TEXT_MAX,
    },
  ];
};

/** The edition in the nearest `Cargo.toml` that names one (a workspace's for an inherited one). */
const cargoEdition = async (dirs: string[]): Promise<string | null> => {
  for (const dir of dirs) {
    const text = await readSmallText(path.join(dir, 'Cargo.toml'));
    const m = text?.match(/^\s*edition\s*=\s*["'](\d{4})["']/m);
    if (m) return m[1]!;
  }
  return null;
};

/** The steps for a file, in order; none when nothing applies. */
const plan = async (
  abs: string,
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  lookup: Lookup,
): Promise<Step[]> => {
  const ext = path.extname(abs).toLowerCase();
  const folder = path.dirname(abs);
  const dirs = foldersUp(folder, root);
  if (JS_FAMILY.has(ext)) return jsSteps(abs, dirs, ext, node, root, lookup);
  if (PYTHON_EXTS.has(ext)) return pythonSteps(abs, dirs, env);
  if (ext === '.rs') {
    const rustfmt = onPath('rustfmt', env);
    if (!rustfmt) return [];
    const edition = await cargoEdition(dirs);
    return [
      {
        name: 'rustfmt',
        file: rustfmt,
        args: edition ? ['--edition', edition] : [],
        cwd: folder,
        // rustup's proxy installs a project's rust-toolchain.toml toolchain otherwise.
        env: { RUSTUP_AUTO_INSTALL: '0' },
        answer: 'stdout',
        maxBytes: FILE_TEXT_MAX,
      },
    ];
  }
  if (ext === '.go') {
    const gofmt = onPath('gofmt', env);
    if (!gofmt) return [];
    return [
      {
        name: 'gofmt',
        file: gofmt,
        args: [],
        cwd: folder,
        answer: 'stdout',
        maxBytes: FILE_TEXT_MAX,
      },
    ];
  }
  return [];
};

type Ran = { code: number | null; stdout: Buffer; stderr: string };

/** The longest wait for taskkill (Windows) before giving up on it. */
const KILL_WAIT_MS = 5_000;

/**
 * Kills a process and everything it started (a node bin often starts the
 * real tool); resolves once that's done, so the files it held are let go.
 * Once it has exited (and been reaped) its pid may be someone else's: only
 * its group is killed then (POSIX; a group's id isn't reused while it lives),
 * and nothing on Windows.
 */
export const killTree = (
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'exitCode' | 'signalCode'>,
): Promise<void> => {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve();
  const exited = child.exitCode !== null || child.signalCode !== null;
  if (process.platform === 'win32') {
    if (exited) return Promise.resolve();
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, KILL_WAIT_MS);
      execFile(
        path.join(root, 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    if (!exited) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }
  return Promise.resolve();
};

/**
 * Runs one tool with `input` on stdin. Resolves when it exits (its output
 * then, or a moment later if a child of it holds the pipe); rejects at the
 * time limit (killing the tree), past the output limit, or when it can't start.
 */
const run = (
  step: Step,
  input: Buffer,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  launch: FormatOptions['launch'],
  node: string,
): Promise<Ran> =>
  new Promise<Ran>((resolve, reject) => {
    const how =
      launch && step.file !== node
        ? launch(step.file, step.args)
        : { file: step.file, args: step.args };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(how.file, how.args, {
        cwd: step.cwd,
        env: {
          ...env,
          ...step.env,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
        windowsHide: true,
        // Its own process group, so the whole tree can be killed (Windows: taskkill /T).
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      reject(failed(`${step.name} could not start: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    let exitCode: number | null = null;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      fn();
    };
    const stop = (err: ServiceError): void =>
      finish(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        void killTree(child).then(() => reject(err));
      });
    const timer = setTimeout(
      () => stop(failed(`${step.name} took longer than ${Math.round(timeoutMs / 1000)} s`)),
      timeoutMs,
    );
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > step.maxBytes) return stop(failed(`${step.name}: the answer is too large`));
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 16_384) stderr += d.toString('utf8');
    });
    const done = (): void =>
      finish(() => resolve({ code: exitCode, stdout: Buffer.concat(out), stderr }));
    child.on('error', (e) => stop(failed(`${step.name} could not start: ${e.message}`)));
    child.on('exit', (code) => {
      exitCode = code;
      // A child of the tool may still hold the pipe: what came is the answer.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        // Its group outlives it while a child holds on (POSIX); on Windows the
        // pid of an exited process may already be someone else's.
        if (process.platform !== 'win32') void killTree(child);
        done();
      }, CLOSE_GRACE_MS);
    });
    child.on('close', (code) => {
      exitCode ??= code;
      done();
    });
    // A tool that exits before reading all of stdin must not fail the write.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The first line that says what went wrong, tidied (no colours, `[error]`, absolute path). */
const firstErrorLine = (text: string, abs: string, rel: string): string | null => {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .replace(ANSI, '')
      .replace(/^\[error\]\s*/i, '')
      .trim();
    if (!line) continue;
    // ESLint's crash banner says nothing about the problem.
    if (/^Oops! Something went wrong/i.test(line) || /^ESLint: \d/.test(line)) continue;
    // The path as the tool printed it, with either separator.
    return line.split(abs).join(rel).split(abs.replace(/\\/g, '/')).join(rel).slice(0, 300);
  }
  return null;
};

type EslintResult = {
  output?: unknown;
  fatalErrorCount?: unknown;
  messages?: { fatal?: unknown; message?: unknown; line?: unknown; column?: unknown }[];
};

/** The text a step answered with; null: not for this file (skipped). */
const answerOf = (step: Step, ran: Ran, input: string, abs: string, rel: string): string | null => {
  const why = (): string =>
    firstErrorLine(ran.stderr, abs, rel) ??
    firstErrorLine(ran.stdout.toString('utf8'), abs, rel) ??
    `exited with code ${ran.code}`;
  if (step.answer === 'stdout') {
    if (ran.code !== 0) {
      if (NOT_APPLICABLE[step.name]?.test(ran.stderr)) return null;
      throw failed(`${step.name}: ${why()}`);
    }
    const text = ran.stdout.toString('utf8');
    if (text.trim() === '' && input.trim() !== '') throw failed(`${step.name} returned nothing`);
    return text;
  }
  // ESLint: 0 clean, 1 problems left (its fixes still count), 2 it failed.
  if (ran.code !== 0 && ran.code !== 1) throw failed(`${step.name}: ${why()}`);
  let results: unknown;
  try {
    results = JSON.parse(ran.stdout.toString('utf8'));
  } catch {
    throw failed(`${step.name}: ${why()}`);
  }
  const result = Array.isArray(results) ? (results[0] as EslintResult | undefined) : undefined;
  if (!result || typeof result !== 'object') throw failed(`${step.name}: no report`);
  const fatal = result.messages?.find((m) => m.fatal === true);
  if (fatal || (typeof result.fatalErrorCount === 'number' && result.fatalErrorCount > 0)) {
    const where =
      typeof fatal?.line === 'number' ? ` (${fatal.line}:${String(fatal.column ?? 0)})` : '';
    const message =
      typeof fatal?.message === 'string' ? fatal.message : 'it could not read the file';
    throw failed(`${step.name}: ${message}${where}`);
  }
  return typeof result.output === 'string' ? result.output : input;
};

/** `text` with the line ending `eol` throughout. */
const withEol = (text: string, eol: 'lf' | 'crlf'): string => {
  const lf = text.replace(/\r\n?/g, '\n');
  return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
};

/** A format waiting for its turn. */
type Waiting = { key: string; since: number; maxWaitMs: number; go: (run: boolean) => void };

/** Formats running now; the ones waiting for a turn, in order. */
let running = 0;
const waiting: Waiting[] = [];

/** The next waiting format still worth running gets the turn (the ones waited too long are skipped). */
const handOver = (): void => {
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    if (Date.now() - next.since > next.maxWaitMs) {
      next.go(false);
      continue;
    }
    next.go(true);
    return;
  }
  running--;
};

/**
 * Runs `fn` when fewer than `FORMAT_RUNNING_MAX` formats are running. One
 * that waited past `maxWaitMs` is skipped (nobody waits for it any more), and
 * so is one waiting for `key` when a newer one for it comes.
 */
const inTurn = async <T>(key: string, maxWaitMs: number, fn: () => Promise<T>): Promise<T> => {
  if (running < FORMAT_RUNNING_MAX) running++;
  else {
    const go = await new Promise<boolean>((resolve) => {
      const me: Waiting = { key, since: Date.now(), maxWaitMs, go: resolve };
      const older = waiting.findIndex((w) => w.key === key);
      if (older < 0) waiting.push(me);
      else waiting.splice(older, 1, me)[0]!.go(false);
    });
    // Skipped: the turn (if any) went to the next one; `running` is as it was.
    if (!go) throw failed('Skipped: a newer save of this file came, or it waited too long');
  }
  // The turn is handed over by the one that ends: `running` stays as it is.
  try {
    return await fn();
  } finally {
    handOver();
  }
};

/**
 * `content` (the file `rel` of the chat folder `cwd`, unsaved) formatted by
 * the project's tools. `content` null: no tool applies; `tools`: what ran.
 * At most `FORMAT_RUNNING_MAX` run at once; the rest wait their turn.
 */
export const formatContent = (
  cwd: string,
  rel: string,
  content: string,
  eol: 'lf' | 'crlf',
  o: FormatOptions = {},
): Promise<FileFormatResult> =>
  inTurn(`${cwd}\0${rel}`, o.queueWaitMs ?? FORMAT_QUEUE_WAIT_MS, () =>
    formatNow(cwd, rel, content, eol, o),
  );

const formatNow = async (
  cwd: string,
  rel: string,
  content: string,
  eol: 'lf' | 'crlf',
  o: FormatOptions,
): Promise<FileFormatResult> => {
  const where = await resolveInProject(cwd, rel, { allowMissing: true });
  if (where.exists && !(await stat(where.abs)).isFile()) {
    throw new ServiceError(FILES_ERRORS.notAFile, `${where.rel || 'This'} is not a file`);
  }
  const env = o.env ?? process.env;
  const node = o.node ?? process.execPath;
  const steps = await plan(where.abs, where.root, node, env, {
    owned: o.ownedByMe ?? ownedByMe,
    git: o.git ?? formatGit,
  });
  let text = content;
  const tools: string[] = [];
  let note: string | undefined;
  for (const step of steps) {
    try {
      if (step.missing !== undefined) throw failed(step.missing);
      const ran = await run(
        step,
        Buffer.from(text, 'utf8'),
        env,
        o.timeoutMs ?? FORMAT_TIMEOUT_MS,
        o.launch,
        node,
      );
      const answer = answerOf(step, ran, text, where.abs, where.rel);
      if (answer === null) continue;
      text = answer;
      tools.push(step.name);
    } catch (err) {
      // A later tool failing keeps what the earlier ones did (Prettier's text when ESLint fails).
      const formatFailure = err instanceof ServiceError && err.code === FILES_ERRORS.formatFailed;
      if (!formatFailure || tools.length === 0) throw err;
      note = err.message;
      break;
    }
  }
  if (tools.length === 0) return { content: null, tools: [] };
  if (content.startsWith('\uFEFF') && !text.startsWith('\uFEFF')) text = `\uFEFF${text}`;
  text = withEol(text, eol);
  if (Buffer.byteLength(text, 'utf8') > FILE_TEXT_MAX) {
    throw failed('The formatted file is too large to save here');
  }
  return note === undefined ? { content: text, tools } : { content: text, tools, note };
};
