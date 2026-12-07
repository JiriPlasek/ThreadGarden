import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_APPEND,
  CODEX_INSTRUCTIONS,
  TG_SERVER,
  TG_TOOL_NAMES,
  createTgServer,
  isThreadgardenTool,
  tgHandlers,
} from '../../src/chat/tg-tools.js';
import { put, tmpProject } from '../files/helpers.js';

type Result = { content: { type: string; text: string }[]; isError?: boolean };
const text = (r: Result): string => r.content.map((c) => c.text).join('\n');

const project = () => {
  const root = tmpProject('tg-tools-');
  put(root, 'src/greet.ts', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n') + '\n');
  put(root, 'README.md', '# Hi\n');
  mkdirSync(path.join(root, 'docs'));
  return root;
};

describe('threadgarden tools: suggest_open', () => {
  it('accepts a file inside the folder, with lines, and says nothing opened', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({
      path: 'src/greet.ts',
      line: 3,
      endLine: 5,
      reason: 'The greeting',
    })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('src/greet.ts:3-5');
    expect(text(r)).toMatch(/only if they click/i);
  });

  it('takes an absolute path inside the folder', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: path.join(root, 'src', 'greet.ts') })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('src/greet.ts');
  });

  it('takes an absolute path through another name of the folder (a symlink)', async () => {
    const root = project();
    const alias = path.join(tmpProject('tg-alias-'), 'alias');
    try {
      symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // no symlinks here
    }
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({
      path: path.join(alias, 'src', 'greet.ts'),
      line: 2,
    })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Open src/greet.ts:2.');
    // A deleted file: its folder by the other name.
    const d = (await h.suggestDiff({ path: path.join(alias, 'src', 'removed.ts') })) as Result;
    expect(d.isError).toBeFalsy();
    expect(text(d)).toContain('Open the changes to src/removed.ts.');
  });

  it.each([
    ['a share (UNC)', String.raw`\\attacker\share\x.ts`],
    ['a share written with slashes', '//attacker/share/x.ts'],
    ['a long path', String.raw`\\?\UNC\attacker\share\x.ts`],
  ])('never looks up %s (Windows would connect to it): outside', async (_what, p) => {
    const root = project();
    const looked: string[] = [];
    const h = tgHandlers({
      cwd: root,
      openTabs: () => [],
      realpath: async (x) => {
        looked.push(x);
        return x;
      },
    });
    for (const r of [await h.suggestOpen({ path: p }), await h.suggestDiff({ path: p })]) {
      expect((r as Result).isError).toBe(true);
      expect(text(r as Result)).toMatch(/outside this chat's folder/);
    }
    expect(looked.filter((x) => x !== root)).toEqual([]);
  });

  it('never looks up a path on another drive than the folder (Windows)', async () => {
    const looked: string[] = [];
    const h = tgHandlers({
      cwd: String.raw`C:\work\alpha`,
      platform: 'win32',
      openTabs: () => [],
      realpath: async (x) => {
        looked.push(x);
        return x;
      },
    });
    const r = (await h.suggestOpen({ path: String.raw`D:\x\a.ts` })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/outside this chat's folder/);
    expect(looked).toEqual([String.raw`C:\work\alpha`]);
  });

  it('takes a line written into the path (src/greet.ts:4)', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: 'src/greet.ts:4' })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('src/greet.ts:4');
  });

  it.each([
    ['a .. that leaves the folder', '../outside.ts'],
    ['a .. inside the path that leaves it', 'src/../../outside.ts'],
    ['an absolute path outside', path.resolve('/etc/passwd')],
  ])('refuses %s', async (_what, p) => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: p })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/outside this chat's folder/);
  });

  it('refuses a symlink that leads outside', async () => {
    const root = project();
    const outside = tmpProject('tg-outside-');
    put(outside, 'secret.ts', 'x');
    try {
      symlinkSync(
        outside,
        path.join(root, 'link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return; // no symlinks here
    }
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: 'link/secret.ts' })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/outside this chat's folder/);
  });

  it('says a missing file does not exist', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: 'src/nope.ts' })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/src\/nope\.ts doesn't exist/);
  });

  it('refuses a folder', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: 'docs' })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/folder/);
  });

  it('refuses a line past the end of the file, naming its length', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const huge = (await h.suggestOpen({ path: 'src/greet.ts', line: 1_000_000 })) as Result;
    expect(huge.isError).toBe(true);
    expect(text(huge)).toMatch(/has 10 lines/);
    const end = (await h.suggestOpen({ path: 'src/greet.ts', line: 2, endLine: 99 })) as Result;
    expect(end.isError).toBe(true);
  });

  it('refuses an end line before the start line', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestOpen({ path: 'src/greet.ts', line: 5, endLine: 2 })) as Result;
    expect(r.isError).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a pipe with a line rather than wait on it',
    async () => {
      const root = project();
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      const h = tgHandlers({ cwd: root, openTabs: () => [] });
      const r = (await h.suggestOpen({ path: 'pipe', line: 1 })) as Result;
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/isn't a file/);
    },
    5_000,
  );

  it('refuses an empty path and a NUL', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    expect(((await h.suggestOpen({ path: '' })) as Result).isError).toBe(true);
    expect(((await h.suggestOpen({ path: 'src/\0x.ts' })) as Result).isError).toBe(true);
  });
});

describe('threadgarden tools: suggest_diff', () => {
  it('accepts a file of the folder, and a deleted one whose folder is there', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestDiff({ path: 'src/greet.ts' })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('src/greet.ts');
    const gone = (await h.suggestDiff({ path: 'src/removed.ts', source: 'sinceStart' })) as Result;
    expect(gone.isError).toBeFalsy();
  });

  it('takes a line written into the path as the file (src/greet.ts:4)', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestDiff({ path: 'src/greet.ts:4' })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Open the changes to src/greet.ts.');
    const range = (await h.suggestDiff({ path: 'src/greet.ts:4-6' })) as Result;
    expect(text(range)).toContain('Open the changes to src/greet.ts.');
  });

  it('refuses a path outside the folder', async () => {
    const root = project();
    const h = tgHandlers({ cwd: root, openTabs: () => [] });
    const r = (await h.suggestDiff({ path: '../x.ts' })) as Result;
    expect(r.isError).toBe(true);
  });
});

describe('threadgarden tools: open_tabs', () => {
  it('lists the open paths once each, sorted, and never any content', async () => {
    const root = project();
    const h = tgHandlers({
      cwd: root,
      openTabs: () => ['src/greet.ts', 'README.md', 'src/greet.ts'],
    });
    const r = (await h.openTabs()) as Result;
    expect(r.isError).toBeFalsy();
    const lines = text(r).split('\n');
    expect(lines.slice(1)).toEqual(['README.md', 'src/greet.ts']);
    // Paths only: the file's text never reaches Claude this way.
    expect(text(r)).not.toContain('a\nb\nc');
  });

  it('says so when nothing is open', async () => {
    const h = tgHandlers({ cwd: project(), openTabs: () => [] });
    expect(text((await h.openTabs()) as Result)).toMatch(/no files/i);
  });
});

describe('threadgarden tools: server and prompt', () => {
  it('names its tools under the threadgarden server', () => {
    expect(TG_SERVER).toBe('threadgarden_app');
    expect(TG_TOOL_NAMES).toEqual([
      'mcp__threadgarden_app__suggest_open',
      'mcp__threadgarden_app__suggest_diff',
      'mcp__threadgarden_app__open_tabs',
    ]);
    expect(isThreadgardenTool('mcp__threadgarden_app__suggest_open')).toBe(true);
    // Only these three: not a project server named threadgarden_app__x or threadgarden.
    expect(isThreadgardenTool('mcp__threadgarden_app__x__suggest_open')).toBe(false);
    expect(isThreadgardenTool('mcp__threadgarden_app__other')).toBe(false);
    expect(isThreadgardenTool('mcp__threadgarden__suggest_open')).toBe(false);
    expect(isThreadgardenTool('mcp__other__suggest_open')).toBe(false);
    expect(isThreadgardenTool('Bash')).toBe(false);
  });

  it('makes an SDK server with the three tools', () => {
    const server = createTgServer({ cwd: project(), openTabs: () => [] });
    expect(server.type).toBe('sdk');
    expect(server.name).toBe('threadgarden_app');
    expect(server.instance).toBeDefined();
  });

  it('tells Claude where it runs, about the tools and path:line', () => {
    expect(CLAUDE_APPEND).toMatch(/Threadgarden/);
    expect(CLAUDE_APPEND).toMatch(/suggest_open/);
    expect(CLAUDE_APPEND).toMatch(/open_tabs/);
    expect(CLAUDE_APPEND).toMatch(/:42/);
    expect(CLAUDE_APPEND).toMatch(
      /always write the full path from the working folder, even right after naming a folder/i,
    );
    // Codex has no tools: the same text without them.
    expect(CODEX_INSTRUCTIONS).toMatch(/Threadgarden/);
    expect(CODEX_INSTRUCTIONS).not.toMatch(/suggest_open|open_tabs/);
    expect(CODEX_INSTRUCTIONS).toMatch(
      /always write the full path from the working folder, even right after naming a folder/i,
    );
  });
});
