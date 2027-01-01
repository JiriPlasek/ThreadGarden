import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import type { ProcessList, SavedCommand } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { ServiceError } from '../../src/errors.js';
import {
  CLAUDE_APPEND,
  CODEX_INSTRUCTIONS,
  TG_SERVER,
  TG_READ_TOOLS,
  TG_TOOL_NAMES,
  createTgServer,
  isThreadgardenTool,
  isTgReadTool,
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
      'mcp__threadgarden_app__list_processes',
      'mcp__threadgarden_app__save_process',
      'mcp__threadgarden_app__delete_process',
      'mcp__threadgarden_app__order_processes',
      'mcp__threadgarden_app__schedule_followup',
      'mcp__threadgarden_app__start_process',
      'mcp__threadgarden_app__stop_process',
      'mcp__threadgarden_app__restart_process',
      'mcp__threadgarden_app__process_output',
      'mcp__threadgarden_app__propose_threads',
      'mcp__threadgarden_app__list_threads',
      'mcp__threadgarden_app__read_thread',
      'mcp__threadgarden_app__message_thread',
      'mcp__threadgarden_app__commit_thread',
      'mcp__threadgarden_app__stop_thread',
      'mcp__threadgarden_app__archive_thread',
    ]);
    // Only the ones that change nothing run without asking.
    expect(TG_READ_TOOLS).toEqual([
      'mcp__threadgarden_app__suggest_open',
      'mcp__threadgarden_app__suggest_diff',
      'mcp__threadgarden_app__open_tabs',
      'mcp__threadgarden_app__list_processes',
    ]);
    expect(isTgReadTool('mcp__threadgarden_app__list_processes')).toBe(true);
    expect(isTgReadTool('mcp__threadgarden_app__save_process')).toBe(false);
    expect(isTgReadTool('mcp__threadgarden_app__schedule_followup')).toBe(false);
    expect(isThreadgardenTool('mcp__threadgarden_app__schedule_followup')).toBe(true);
    expect(isThreadgardenTool('mcp__threadgarden_app__suggest_open')).toBe(true);
    // Only these three: not a project server named threadgarden_app__x or threadgarden.
    expect(isThreadgardenTool('mcp__threadgarden_app__x__suggest_open')).toBe(false);
    expect(isThreadgardenTool('mcp__threadgarden_app__other')).toBe(false);
    expect(isThreadgardenTool('mcp__threadgarden__suggest_open')).toBe(false);
    expect(isThreadgardenTool('mcp__other__suggest_open')).toBe(false);
    expect(isThreadgardenTool('Bash')).toBe(false);
  });

  it('makes an SDK server with its tools', () => {
    const server = createTgServer({ cwd: project(), openTabs: () => [] });
    expect(server.type).toBe('sdk');
    expect(server.name).toBe('threadgarden_app');
    expect(server.instance).toBeDefined();
  });

  it('tells Claude where it runs, about the tools and path:line', () => {
    expect(CLAUDE_APPEND).toMatch(/Threadgarden/);
    expect(CLAUDE_APPEND).toMatch(/suggest_open/);
    expect(CLAUDE_APPEND).toMatch(/open_tabs/);
    expect(CLAUDE_APPEND).toMatch(/list_processes/);
    expect(CLAUDE_APPEND).toMatch(/schedule_followup/);
    expect(CLAUDE_APPEND).toMatch(/:42/);
    expect(CLAUDE_APPEND).toMatch(
      /always write the full path from the working folder, even right after naming a folder/i,
    );
    // Codex has no tools: the same text without them.
    expect(CODEX_INSTRUCTIONS).toMatch(/Threadgarden/);
    expect(CODEX_INSTRUCTIONS).not.toMatch(/suggest_open|open_tabs|process|schedule_followup/);
    expect(CODEX_INSTRUCTIONS).toMatch(
      /always write the full path from the working folder, even right after naming a folder/i,
    );
  });

  it('tells both agents the team handoff limit', () => {
    for (const text of [CLAUDE_APPEND, CODEX_INSTRUCTIONS]) {
      expect(text).toContain('@Claude or @Codex');
      expect(text).toContain('at most 4,000 characters');
    }
  });
});

// ── Processes and follow-ups ────────────────────────────────────────────────

/** A folder's processes as the manager keeps them, in memory. */
const fakeProcesses = (
  o: { scripts?: [file: string, name: string][]; running?: string[] } = {},
) => {
  let saved: SavedCommand[] = [];
  let n = 0;
  const calls: string[] = [];
  const running = new Set(o.running ?? []);
  return {
    calls,
    saved: () => saved.map((c) => `${c.name}: ${c.command}`),
    api: {
      list: async (): Promise<ProcessList> => ({
        entries: [
          ...(o.scripts ?? []).map(([file, name]) => ({
            kind: 'script' as const,
            source: file === 'Makefile' ? ('make' as const) : ('npm' as const),
            file: file as 'package.json',
            name,
            command: file === 'Makefile' ? `make ${name}` : `pnpm run ${name}`,
          })),
          ...saved,
        ],
        notes: [],
        runs: [...running].map((name, i) => ({
          runId: `r${i}`,
          key: `k${i}`,
          name,
          command: 'x',
          runFolder: '/p',
          folder: '',
          entry: { kind: 'saved' as const, id: 'x' },
          cols: 80,
          rows: 24,
          startedAt: 1,
          state: 'running' as const,
        })),
      }),
      save: (c: { id?: string; name: string; command: string }): SavedCommand => {
        calls.push(`save ${c.id ?? 'new'} ${c.name}`);
        if (c.id) {
          saved = saved.map((x) => (x.id === c.id ? { ...x, command: c.command } : x));
          return saved.find((x) => x.id === c.id)!;
        }
        const made = { kind: 'saved' as const, id: `c${++n}`, name: c.name, command: c.command };
        saved.push(made);
        return made;
      },
      remove: (id: string): void => {
        const c = saved.find((x) => x.id === id)!;
        if (running.has(c.name)) throw new ServiceError('INVALID_PARAMS', `Stop ${c.name} first.`);
        calls.push(`remove ${c.name}`);
        saved = saved.filter((x) => x.id !== id);
      },
      order: (ids: string[]): void => {
        calls.push(`order ${ids.join(',')}`);
        const first = ids.map((id) => saved.find((x) => x.id === id)!);
        saved = [...first, ...saved.filter((x) => !ids.includes(x.id))];
      },
    },
  };
};

describe('threadgarden tools: processes', () => {
  it('lists the saved commands in order, the scanned scripts by file, and what runs', async () => {
    const f = fakeProcesses({
      scripts: [
        ['package.json', 'dev'],
        ['package.json', 'build'],
        ['Makefile', 'release'],
      ],
      running: ['compose'],
    });
    f.api.save({ name: 'compose', command: 'docker compose up' });
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const out = text((await h.listProcesses()) as Result);
    expect(out).toContain('compose: docker compose up');
    expect(out).toMatch(/package\.json[\s\S]*dev: pnpm run dev[\s\S]*build: pnpm run build/);
    expect(out).toContain('release: make release');
    expect(out).toMatch(/never changed|stay/i);
    expect(out).toMatch(/Running[\s\S]*compose/);
  });

  it('adds a saved command, and refuses a name taken unless replace is set', async () => {
    const f = fakeProcesses();
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const r = (await h.saveProcess({ name: 'dev', command: 'pnpm dev' })) as Result;
    expect(r.isError).toBeFalsy();
    expect(text(r)).toMatch(/Saved dev/);
    expect(text(r)).toMatch(/nothing (ran|was run|started)/i);
    const taken = (await h.saveProcess({ name: 'dev', command: 'vite' })) as Result;
    expect(taken.isError).toBe(true);
    expect(text(taken)).toMatch(/replace/);
    expect(f.saved()).toEqual(['dev: pnpm dev']);
    const replaced = (await h.saveProcess({
      name: 'dev',
      command: 'vite',
      replace: true,
    })) as Result;
    expect(replaced.isError).toBeFalsy();
    expect(f.saved()).toEqual(['dev: vite']);
  });

  it('deletes a saved command; a scanned script is refused and stays, nothing deleted', async () => {
    const f = fakeProcesses({ scripts: [['package.json', 'lint']] });
    f.api.save({ name: 'old', command: 'echo' });
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const scanned = (await h.deleteProcess({ name: 'lint' })) as Result;
    expect(scanned.isError).toBe(true);
    expect(text(scanned)).toMatch(/lint comes from package\.json/);
    expect(text(scanned)).toMatch(/never changes the project's files/);
    const missing = (await h.deleteProcess({ name: 'nope' })) as Result;
    expect(missing.isError).toBe(true);
    expect(f.calls.filter((c) => c.startsWith('remove'))).toEqual([]);
    const ok = (await h.deleteProcess({ name: 'old' })) as Result;
    expect(ok.isError).toBeFalsy();
    expect(f.saved()).toEqual([]);
  });

  it("passes on the manager's refusal of a running command", async () => {
    const f = fakeProcesses({ running: ['dev'] });
    f.api.save({ name: 'dev', command: 'pnpm dev' });
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const r = (await h.deleteProcess({ name: 'dev' })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('Stop dev first.');
  });

  it('orders the saved commands by name; an unknown or scanned name changes nothing', async () => {
    const f = fakeProcesses({ scripts: [['package.json', 'build']] });
    for (const name of ['a', 'b', 'c']) f.api.save({ name, command: `echo ${name}` });
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const scanned = (await h.orderProcesses({ names: ['c', 'build'] })) as Result;
    expect(scanned.isError).toBe(true);
    expect(text(scanned)).toMatch(/build comes from package\.json/);
    const twice = (await h.orderProcesses({ names: ['c', 'c'] })) as Result;
    expect(twice.isError).toBe(true);
    expect(f.calls.some((c) => c.startsWith('order'))).toBe(false);
    const ok = (await h.orderProcesses({ names: ['c', 'a'] })) as Result;
    expect(ok.isError).toBeFalsy();
    expect(f.saved().map((s) => s.split(':')[0])).toEqual(['c', 'a', 'b']);
    expect(text(ok)).toMatch(/c, a, b/);
  });

  it('says the processes are not available where none are wired', async () => {
    const h = tgHandlers({ cwd: project(), openTabs: () => [] });
    for (const r of [
      await h.listProcesses(),
      await h.saveProcess({ name: 'x', command: 'y' }),
      await h.deleteProcess({ name: 'x' }),
      await h.orderProcesses({ names: ['x'] }),
    ] as Result[]) {
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/not available/i);
    }
  });
});

describe('threadgarden tools: schedule_followup', () => {
  const followUps = (pending = 0) => {
    const made: { text: string; sendAt: number }[] = [];
    return {
      made,
      api: {
        pending: () => pending + made.length,
        schedule: (t: string, sendAt: number) => void made.push({ text: t, sendAt }),
      },
    };
  };

  it('schedules a message in this chat that many minutes from now', async () => {
    const f = followUps();
    const h = tgHandlers({
      cwd: project(),
      openTabs: () => [],
      followUps: f.api,
      now: () => Date.UTC(2026, 11, 14, 10, 0),
    });
    const r = (await h.scheduleFollowup({ message: 'Check the build.', minutes: 20 })) as Result;
    expect(r.isError).toBeFalsy();
    expect(f.made).toEqual([{ text: 'Check the build.', sendAt: Date.UTC(2026, 11, 14, 10, 20) }]);
    expect(text(r)).toMatch(/in 20 minutes/);
    expect(text(r)).toMatch(/cancel/i);
  });

  it('refuses an empty message and a chat with 5 waiting', async () => {
    const h = tgHandlers({ cwd: project(), openTabs: () => [], followUps: followUps().api });
    expect(((await h.scheduleFollowup({ message: '  ', minutes: 5 })) as Result).isError).toBe(
      true,
    );
    const full = tgHandlers({ cwd: project(), openTabs: () => [], followUps: followUps(5).api });
    const r = (await full.scheduleFollowup({ message: 'Hi', minutes: 5 })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/5 scheduled messages/);
  });

  it("passes on the store's refusal", async () => {
    const h = tgHandlers({
      cwd: project(),
      openTabs: () => [],
      followUps: {
        pending: () => 0,
        schedule: () => {
          throw new ServiceError('NOT_FOUND', 'Unknown chat x');
        },
      },
    });
    const r = (await h.scheduleFollowup({ message: 'Hi', minutes: 5 })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('Unknown chat x');
  });

  it('says it is not available where no follow-ups are wired', async () => {
    const h = tgHandlers({ cwd: project(), openTabs: () => [] });
    const r = (await h.scheduleFollowup({ message: 'Hi', minutes: 5 })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/not available/i);
  });
});

describe('threadgarden tools: names', () => {
  it('refuses a saved command name with a line break, so the list stays one line each', async () => {
    const f = fakeProcesses();
    const h = tgHandlers({ cwd: project(), openTabs: () => [], processes: f.api });
    const r = (await h.saveProcess({ name: 'a\n- b', command: 'x' })) as Result;
    expect(r.isError).toBe(true);
    expect(f.saved()).toEqual([]);
  });
});
