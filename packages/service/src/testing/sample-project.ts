/**
 * Files in a chat for the mock service: a small real project on disk, made in
 * the mock's temp dir at start, for the chats of one mock project (`proj-47`)
 * to browse, read, save and diff. Its shape is fixed so the desktop's e2e can
 * rely on it (see `SAMPLE_FILES` and the mock-main file comment):
 *
 * - a TypeScript project: `package.json` (scripts `dev` and `build`; no lock
 *   file, so they run with npm), `tsconfig.json`, `README.md`, `src/index.ts`,
 *   `src/greet.ts`, `src/util/math.ts`;
 * - `notes/windows.txt` with CRLF line endings;
 * - `assets/logo.png`, a small PNG;
 * - gitignored: `dist/index.js`, `debug.log` (and `node_modules/`);
 * - a git repo (branch `main`) with one commit of all of that, then one
 *   change not committed: `src/greet.ts`;
 * - edits in two chats' transcripts (`sampleEdits`): `src/greet.ts`,
 *   `src/util/math.ts`, `README.md`, and one inside `.claude/worktrees/`
 *   (left out of "Edited in this chat"). Those edits aren't on disk but for
 *   `src/greet.ts`'s, so only it is listed as edited.
 *
 * Without git on the machine the files are still made, without the repo.
 */
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import type { SessionMessage } from '../sdk/adapter.js';

/** The mock project whose chats get the sample folder (the corpus's `proj-N`). */
export const SAMPLE_PROJECT_INDEX = 47;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (data: Buffer): number => {
  let c = 0xffffffff;
  for (const b of data) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/** A 32×32 PNG: a green square with a lighter border, made here (no binary in the repo). */
export const logoPng = (): Buffer => {
  const size = 32;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows: number[] = [];
  for (let y = 0; y < size; y++) {
    rows.push(0); // no filter
    for (let x = 0; x < size; x++) {
      const edge = x < 3 || y < 3 || x >= size - 3 || y >= size - 3;
      rows.push(...(edge ? [134, 239, 172] : [22, 163, 74]));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/** `src/greet.ts` as committed; the working copy has an uncommitted change (`GREET_NOW`). */
export const GREET_COMMITTED = [
  "import { log } from './util/log';",
  '',
  '// Greets someone by name.',
  'export const greet = (name: string): string => {',
  "  const who = name.trim() || 'there';",
  '  log(`greeting ${who}`);',
  '  return `Hello, ${who}!`;',
  '};',
  '',
].join('\n');

export const GREET_NOW = [
  "import { log } from './util/log';",
  '',
  '// Greets someone by name, a few times.',
  'export const greet = (name: string, times = 2): string => {',
  "  const who = name.trim() || 'there';",
  '  log(`greeting ${who}`, { times });',
  '  return `Hello, ${who}! `.repeat(times).trim();',
  '};',
  '',
].join('\n');

/** Every file of the sample project, by `/` path (what is committed; `src/greet.ts` changes after). */
export const SAMPLE_FILES: Record<string, string | Buffer> = {
  '.gitignore': 'dist/\nnode_modules/\n*.log\n',
  'package.json': `${JSON.stringify(
    {
      name: 'sample-greeter',
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: { dev: 'vite', build: 'tsc -p .' },
      devDependencies: { typescript: '^5.6.0' },
    },
    null,
    2,
  )}\n`,
  'tsconfig.json': `${JSON.stringify(
    { compilerOptions: { target: 'ES2022', module: 'ESNext', outDir: 'dist', strict: true } },
    null,
    2,
  )}\n`,
  'README.md': '# Sample greeter\n\nA tiny project for trying files in a chat.\n',
  'src/index.ts': "import { greet } from './greet';\n\nconsole.log(greet('world'));\n",
  'src/greet.ts': GREET_COMMITTED,
  'src/util/log.ts': 'export const log = (...args: unknown[]): void => console.log(...args);\n',
  'src/util/math.ts':
    'export const add = (a: number, b: number): number => a + b;\n\nexport const double = (n: number): number => add(n, n);\n',
  'notes/windows.txt': 'Written on Windows.\r\nEvery line ends in CRLF.\r\nSaving keeps it so.\r\n',
  'assets/logo.png': logoPng(),
  // Ignored by .gitignore: hidden unless "Show hidden".
  'dist/index.js': 'console.log("Hello, world!");\n',
  'debug.log': 'debug: started\n',
};

const write = async (root: string, rel: string, body: string | Buffer): Promise<void> => {
  const file = path.join(root, ...rel.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
};

const git = (cwd: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '-c',
        'user.name=Threadgarden Mock',
        '-c',
        'user.email=mock@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'init.defaultBranch=main',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: '2026-11-30T09:00:00Z',
          GIT_COMMITTER_DATE: '2026-11-30T09:00:00Z',
        },
      },
      (err) => (err ? reject(err) : resolve()),
    );
  });

/**
 * Makes the sample project in `root` (a new folder): its files, a git repo
 * with one commit, then the uncommitted change. Resolves whether it has git.
 */
export const writeSampleProject = async (root: string): Promise<{ git: boolean }> => {
  await mkdir(root, { recursive: true });
  for (const [rel, body] of Object.entries(SAMPLE_FILES)) await write(root, rel, body);
  let hasGit = true;
  try {
    await git(root, ['init', '-q']);
    // The repo's own setting, so a machine with autocrlf on sees the CRLF file unchanged.
    await git(root, ['config', 'core.autocrlf', 'false']);
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-q', '-m', 'Sample greeter']);
  } catch {
    hasGit = false;
  }
  await write(root, 'src/greet.ts', GREET_NOW);
  return { git: hasGit };
};

const iso = (at: number): string => new Date(at).toISOString();

/**
 * Edit calls (and their results) for a mock chat's transcript in the sample
 * project at `root`, timed just before `at`. `which` 0: `src/greet.ts`,
 * `src/util/math.ts` and a worktree file, then a `suggest_open` card and a
 * reply with paths in it; 1: `README.md`.
 */
export const sampleEdits = (
  sessionId: string,
  root: string,
  at: number,
  which: 0 | 1,
): SessionMessage[] => {
  const file = (rel: string) => path.join(root, ...rel.split('/'));
  const calls: { id: string; name: string; input: Record<string, unknown> }[] =
    which === 0
      ? [
          {
            id: `${sessionId}-edit-greet`,
            name: 'Edit',
            input: {
              file_path: file('src/greet.ts'),
              old_string: 'export const greet = (name: string): string => {',
              new_string: 'export const greet = (name: string, times = 2): string => {',
            },
          },
          {
            id: `${sessionId}-write-math`,
            name: 'Write',
            input: {
              file_path: file('src/util/math.ts'),
              content: SAMPLE_FILES['src/util/math.ts'],
            },
          },
          {
            id: `${sessionId}-edit-worktree`,
            name: 'Edit',
            input: {
              file_path: file('.claude/worktrees/agent-1/src/index.ts'),
              old_string: 'world',
              new_string: 'there',
            },
          },
        ]
      : [
          {
            id: `${sessionId}-edit-readme`,
            name: 'Edit',
            input: { file_path: file('README.md'), old_string: 'tiny', new_string: 'small' },
          },
        ];
  if (which === 0) {
    // Claude in Threadgarden: a suggestion card to click.
    calls.push({
      id: `${sessionId}-suggest-greet`,
      name: 'mcp__threadgarden_app__suggest_open',
      input: { path: 'src/greet.ts', line: 4, endLine: 7, reason: 'Where the greeting is built' },
    });
  }
  const out: SessionMessage[] = [];
  calls.forEach((c, i) => {
    const t = at - (calls.length - i) * 1_000;
    out.push({
      type: 'assistant',
      uuid: `${c.id}-call`,
      session_id: sessionId,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: c.id, name: c.name, input: c.input }],
      },
      parent_tool_use_id: null,
      parent_agent_id: null,
      timestamp: iso(t),
    } as SessionMessage);
    out.push({
      type: 'user',
      uuid: `${c.id}-result`,
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: c.id, content: 'Done.' }],
      },
      parent_tool_use_id: null,
      parent_agent_id: null,
      timestamp: iso(t + 500),
    } as SessionMessage);
  });
  if (which === 0) {
    // Paths in Claude's text become links (one of a file that isn't there).
    out.push({
      type: 'assistant',
      uuid: `${sessionId}-paths`,
      session_id: sessionId,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text:
              'The greeting is built in `src/greet.ts:4-7`, and src/index.ts calls it. ' +
              'There is no src/missing.ts.',
          },
        ],
      },
      parent_tool_use_id: null,
      parent_agent_id: null,
      timestamp: iso(at - 200),
    } as SessionMessage);
  }
  return out;
};
