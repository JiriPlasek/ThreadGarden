/**
 * The Processes and follow-up tools against the real `ProcessManager` and
 * `ProcessStore` (wired as `main.ts` wires them), with odd inputs, and the
 * MCP server's schemas and annotations. The project's files must never change.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { PROCESS_NAME_MAX, SHELL_COMMAND_MAX } from '@threadgarden/protocol';
import {
  FOLLOWUP_MAX_MINUTES,
  FOLLOWUPS_MAX_PENDING,
  TG_READ_TOOLS,
  TG_SERVER,
  TG_TOOL_NAMES,
  createTgServer,
  isTgReadTool,
  isThreadgardenTool,
  tgHandlers,
  type TgFollowUps,
  type TgProcesses,
} from '../../src/chat/tg-tools.js';
import type { TgThreads } from '../../src/chat/thread-tools.js';
import { migrate } from '../../src/history/migrations.js';
import { ProcessManager } from '../../src/processes/manager.js';
import { ProcessStore } from '../../src/processes/store.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';
import { tmpProject } from '../files/helpers.js';

type Result = { content: { type: string; text: string }[]; isError?: boolean };
const text = (r: Result): string => r.content.map((c) => c.text).join('\n');

const PKG = JSON.stringify(
  { name: 'x', scripts: { dev: 'vite', build: 'vite build', lint: 'eslint .' } },
  null,
  2,
);
const MAKEFILE = 'release:\n\techo release\n';

/** Every file under `root` with its hash: the project as it is on disk. */
const snapshot = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = path.join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else
        out[path.relative(root, abs)] = createHash('sha1').update(readFileSync(abs)).digest('hex');
    }
  };
  walk(root);
  return out;
};

/** A project with a package.json and a Makefile, and its Processes panel as main.ts wires it. */
const setup = (platform: NodeJS.Platform = 'linux') => {
  const root = tmpProject('tg-adv-');
  writeFileSync(path.join(root, 'package.json'), PKG);
  writeFileSync(path.join(root, 'Makefile'), MAKEFILE);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'a.ts'), 'export {};\n');
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  const store = new ProcessStore(raw, platform);
  const pty = fakePtyFactory();
  const m = new ProcessManager({
    pty: pty.factory,
    line: (c) => ({ file: 'bash', args: ['-lc', c] }),
    env: { PATH: '/bin' },
    store,
    platform,
    emit: () => {},
    now: () => Date.now(),
    timers: {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
    },
    killTree: { platform: 'linux', signal: () => {}, run: () => {} },
  });
  // As main.ts's `tgTools` builds it.
  const processes: TgProcesses = {
    list: () => m.list(root),
    save: (c) => m.saveCommand(root, c),
    remove: (id) => m.deleteCommand(root, id),
    order: (ids) => m.orderCommands(root, ids),
  };
  const h = tgHandlers({ cwd: root, openTabs: () => [], processes });
  const saved = async () =>
    (await m.list(root)).entries
      .filter((e) => e.kind === 'saved')
      .map((e) => `${e.name}: ${e.command}`);
  const before = snapshot(root);
  return { root, raw, store, m, pty, h, processes, saved, unchanged: () => snapshot(root), before };
};

describe('threadgarden tools: processes against the real manager', () => {
  it('trims a name and a command, and finds the trimmed name again', async () => {
    const t = setup();
    const r = (await t.h.saveProcess({ name: '  dev server ', command: '  pnpm dev  ' })) as Result;
    expect(r.isError).toBeFalsy();
    expect(await t.saved()).toEqual(['dev server: pnpm dev']);
    const again = (await t.h.saveProcess({ name: 'dev server', command: 'x' })) as Result;
    expect(again.isError).toBe(true);
    const del = (await t.h.deleteProcess({ name: ' dev server ' })) as Result;
    expect(del.isError).toBeFalsy();
    expect(await t.saved()).toEqual([]);
    expect(t.unchanged()).toEqual(t.before);
  });

  it('refuses names and commands that are only whitespace', async () => {
    const t = setup();
    for (const a of [
      { name: '   ', command: 'x' },
      { name: 'x', command: ' \n\t ' },
      { name: '', command: '' },
    ]) {
      const r = (await t.h.saveProcess(a)) as Result;
      expect(r.isError).toBe(true);
    }
    expect(await t.saved()).toEqual([]);
  });

  it('a saved command may share a scanned script name; delete then takes the saved one, the script stays', async () => {
    const t = setup();
    expect(
      ((await t.h.saveProcess({ name: 'dev', command: 'pnpm dev --host' })) as Result).isError,
    ).toBeFalsy();
    const del = (await t.h.deleteProcess({ name: 'dev' })) as Result;
    expect(del.isError).toBeFalsy();
    const l = await t.m.list(t.root);
    expect(l.entries.some((e) => e.kind === 'script' && e.name === 'dev')).toBe(true);
    // Now only the script is left: refused, with the file it comes from.
    const again = (await t.h.deleteProcess({ name: 'dev' })) as Result;
    expect(again.isError).toBe(true);
    expect(text(again)).toMatch(/dev comes from package\.json/);
    expect(t.unchanged()).toEqual(t.before);
  });

  it('refuses deleting and ordering every scanned script (package.json and Makefile); no file changes', async () => {
    const t = setup();
    await t.h.saveProcess({ name: 'mine', command: 'echo' });
    for (const name of ['dev', 'build', 'lint', 'release']) {
      const d = (await t.h.deleteProcess({ name })) as Result;
      expect(d.isError).toBe(true);
      expect(text(d)).toMatch(/stays/);
      const o = (await t.h.orderProcesses({ names: ['mine', name] })) as Result;
      expect(o.isError).toBe(true);
      expect(text(o)).toMatch(/Nothing changed/);
    }
    expect(await t.saved()).toEqual(['mine: echo']);
    expect(readFileSync(path.join(t.root, 'package.json'), 'utf8')).toBe(PKG);
    expect(readFileSync(path.join(t.root, 'Makefile'), 'utf8')).toBe(MAKEFILE);
    expect(t.unchanged()).toEqual(t.before);
  });

  it('replace: true changes the command in place, keeping its order', async () => {
    const t = setup();
    for (const n of ['a', 'b', 'c']) await t.h.saveProcess({ name: n, command: `echo ${n}` });
    await t.h.orderProcesses({ names: ['c', 'b', 'a'] });
    const r = (await t.h.saveProcess({ name: 'b', command: 'echo B', replace: true })) as Result;
    expect(r.isError).toBeFalsy();
    expect(await t.saved()).toEqual(['c: echo c', 'b: echo B', 'a: echo a']);
  });

  it('replace: true on a name not saved adds it (last), and says it was saved', async () => {
    const t = setup();
    await t.h.saveProcess({ name: 'a', command: 'x' });
    await t.h.orderProcesses({ names: ['a'] });
    const r = (await t.h.saveProcess({ name: 'zz', command: 'y', replace: true })) as Result;
    expect(r.isError).toBeFalsy();
    expect(await t.saved()).toEqual(['a: x', 'zz: y']);
  });

  it('a name is matched exactly: "Dev" is not "dev"', async () => {
    const t = setup();
    await t.h.saveProcess({ name: 'Dev', command: 'x' });
    const d = (await t.h.deleteProcess({ name: 'dev' })) as Result;
    // "dev" is the package.json script, so the refusal says it stays; Dev is untouched.
    expect(d.isError).toBe(true);
    expect(await t.saved()).toEqual(['Dev: x']);
  });

  it('ordering: deleted and new commands, and names left out', async () => {
    const t = setup();
    for (const n of ['a', 'b', 'c', 'd']) await t.h.saveProcess({ name: n, command: n });
    await t.h.orderProcesses({ names: ['d', 'c', 'b', 'a'] });
    await t.h.deleteProcess({ name: 'c' });
    await t.h.saveProcess({ name: 'e', command: 'e' });
    expect((await t.saved()).map((s) => s[0])).toEqual(['d', 'b', 'a', 'e']);
    const r = (await t.h.orderProcesses({ names: ['a'] })) as Result;
    expect(text(r)).toBe('The saved commands now go: a, d, b, e.');
    // A name given twice after trimming is refused and nothing changes.
    const twice = (await t.h.orderProcesses({ names: ['e', ' e '] })) as Result;
    expect(twice.isError).toBe(true);
    expect((await t.saved()).map((s) => s[0])).toEqual(['a', 'd', 'b', 'e']);
  });

  it('an unknown name in the middle changes nothing', async () => {
    const t = setup();
    for (const n of ['a', 'b', 'c']) await t.h.saveProcess({ name: n, command: n });
    const r = (await t.h.orderProcesses({ names: ['c', 'nope', 'a'] })) as Result;
    expect(r.isError).toBe(true);
    expect((await t.saved()).map((s) => s[0])).toEqual(['a', 'b', 'c']);
  });

  it("refuses deleting a running saved command with the manager's words; it stays", async () => {
    const t = setup();
    await t.h.saveProcess({ name: 'srv', command: 'node server.js' });
    const c = (await t.m.list(t.root)).entries.find((e) => e.kind === 'saved')!;
    await t.m.start(
      t.root,
      '',
      { kind: 'saved', id: (c as { id: string }).id },
      { cols: 80, rows: 24 },
    );
    const r = (await t.h.deleteProcess({ name: 'srv' })) as Result;
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('Stop srv first.');
    expect(await t.saved()).toEqual(['srv: node server.js']);
    // list_processes names it as running, and sends no output.
    t.pty.last().emit('SECRET-OUTPUT-LINE\r\n');
    const l = text((await t.h.listProcesses()) as Result);
    expect(l).toMatch(/- srv: running/);
    expect(l).not.toContain('SECRET-OUTPUT-LINE');
  });

  it('list_processes, save, delete and order on a folder with no project files', async () => {
    const root = tmpProject('tg-adv-empty-');
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    const store = new ProcessStore(raw, 'linux');
    const m = new ProcessManager({
      pty: fakePtyFactory().factory,
      line: (c) => ({ file: 'bash', args: ['-lc', c] }),
      env: {},
      store,
      platform: 'linux',
      emit: () => {},
      now: () => 0,
      timers: {
        setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
        setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
        clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
      },
      killTree: { platform: 'linux', signal: () => {}, run: () => {} },
    });
    const h = tgHandlers({
      cwd: root,
      openTabs: () => [],
      processes: {
        list: () => m.list(root),
        save: (c) => m.saveCommand(root, c),
        remove: (id) => m.deleteCommand(root, id),
        order: (ids) => m.orderCommands(root, ids),
      },
    });
    const l = text((await h.listProcesses()) as Result);
    expect(l.match(/\(none\)/g)).toHaveLength(3);
    expect(((await h.deleteProcess({ name: 'x' })) as Result).isError).toBe(true);
    expect(((await h.orderProcesses({ names: ['x'] })) as Result).isError).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it('a saved command of another folder is never touched', async () => {
    const t = setup();
    const other = tmpProject('tg-adv-other-');
    t.m.saveCommand(other, { name: 'keep', command: 'x' });
    await t.h.saveProcess({ name: 'keep', command: 'mine' });
    await t.h.deleteProcess({ name: 'keep' });
    expect(t.store.commands(other).map((c) => c.name)).toEqual(['keep']);
    const r = (await t.h.orderProcesses({ names: ['keep'] })) as Result;
    expect(r.isError).toBe(true);
  });

  it('a name with a line break shows as a line of its own in list_processes (known, not a failure)', async () => {
    const t = setup();
    // The panel's own schema trims, but keeps an inner line break.
    t.m.saveCommand(t.root, { name: 'a\n- fake: rm -rf /', command: 'echo a' });
    const l = text((await t.h.listProcesses()) as Result);
    // Risk, not a failure: a name is written into the list as it is, so an inner line break
    // makes a line that reads like another saved command. A package.json script name can do
    // the same. If this starts failing, names are escaped now: update the expectation.
    expect(l.split('\n')).toContain('- fake: rm -rf /: echo a');
  });
});

describe('threadgarden tools: schedule_followup edges (handler)', () => {
  const at = Date.UTC(2026, 11, 14, 10, 0);
  const make = (pending = 0) => {
    const made: { text: string; sendAt: number }[] = [];
    const followUps: TgFollowUps = {
      pending: () => pending + made.length,
      schedule: (t, sendAt) => void made.push({ text: t, sendAt }),
    };
    return {
      made,
      h: tgHandlers({ cwd: tmpProject('tg-fu-'), openTabs: () => [], followUps, now: () => at }),
    };
  };

  it.each([
    [0, false],
    [-1, false],
    [-0.4, false],
    [0.4, false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
    [FOLLOWUP_MAX_MINUTES + 1, false],
    [1, true],
    [FOLLOWUP_MAX_MINUTES, true],
  ])('minutes %s accepted: %s', async (minutes, accepted) => {
    const f = make();
    const r = (await f.h.scheduleFollowup({ message: 'm', minutes })) as Result;
    expect(r.isError === true).toBe(!accepted);
    expect(f.made).toHaveLength(accepted ? 1 : 0);
  });

  it('rounds a fractional minute and schedules that many whole minutes', async () => {
    const f = make();
    await f.h.scheduleFollowup({ message: 'm', minutes: 1.5 });
    expect(f.made[0]!.sendAt).toBe(at + 2 * 60_000);
    // 10080.4 rounds into range: never later than a week.
    const g = make();
    await g.h.scheduleFollowup({ message: 'm', minutes: FOLLOWUP_MAX_MINUTES + 0.4 });
    expect(g.made[0]!.sendAt - at).toBeLessThanOrEqual(FOLLOWUP_MAX_MINUTES * 60_000);
  });

  it('says the time in words and as the local time that matches sendAt', async () => {
    const f = make();
    const r = text((await f.h.scheduleFollowup({ message: 'm', minutes: 10080 })) as Result);
    expect(r).toMatch(/in 7 days/);
    const d = new Date(at + 10080 * 60_000);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    expect(r).toContain(day);
    expect(r).toMatch(/\(UTC[+-]\d\d:\d\d\)/);
    const g = make();
    expect(text((await g.h.scheduleFollowup({ message: 'm', minutes: 61 })) as Result)).toMatch(
      /in 1 hour 1 minute, at /,
    );
    const k = make();
    expect(text((await k.h.scheduleFollowup({ message: 'm', minutes: 1441 })) as Result)).toMatch(
      /in 1 day 1 minute, at /,
    );
  });

  it('answers with the local time it will send (design: "the local time")', async () => {
    const f = make();
    const r = text((await f.h.scheduleFollowup({ message: 'm', minutes: 20 })) as Result);
    const d = new Date(at + 20 * 60_000);
    const local = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    // Was a bug (fixed): tg-tools.ts scheduleFollowup answers with `toISOString()` (UTC, "…T10:20:00.000Z"),
    // not the local time the design's "Follow-up tool" section asks for. Claude then tells a
    // user in CET "10:20" for a message that sends at 11:20 on their clock. Passes only
    // where the machine's zone is UTC.
    expect(r).toContain(local);
  });

  it('the pending limit: 4 waiting may add one; 5 may not', async () => {
    const four = make(FOLLOWUPS_MAX_PENDING - 1);
    expect(
      ((await four.h.scheduleFollowup({ message: 'm', minutes: 5 })) as Result).isError,
    ).toBeFalsy();
    // The one just made counts: the next is refused.
    expect(((await four.h.scheduleFollowup({ message: 'm', minutes: 5 })) as Result).isError).toBe(
      true,
    );
    expect(four.made).toHaveLength(1);
  });

  it('trims the message it schedules', async () => {
    const f = make();
    await f.h.scheduleFollowup({ message: '\n  Check the build.  \n', minutes: 5 });
    expect(f.made[0]!.text).toBe('Check the build.');
  });

  it('a non-service error from the store is not swallowed as a refusal', async () => {
    const h = tgHandlers({
      cwd: tmpProject('tg-fu-'),
      openTabs: () => [],
      followUps: {
        pending: () => 0,
        schedule: () => {
          throw new TypeError('boom');
        },
      },
    });
    // Thrown synchronously (the handler isn't async); the MCP server awaits it either way.
    await expect(
      Promise.resolve().then(() => h.scheduleFollowup({ message: 'm', minutes: 5 })),
    ).rejects.toThrow('boom');
  });

  it('a throwing pending() rejects rather than scheduling', async () => {
    const made: number[] = [];
    const h = tgHandlers({
      cwd: tmpProject('tg-fu-'),
      openTabs: () => [],
      followUps: {
        pending: () => {
          throw new Error('db closed');
        },
        schedule: (_t, s) => void made.push(s),
      },
    });
    await expect(
      Promise.resolve().then(() => h.scheduleFollowup({ message: 'm', minutes: 5 })),
    ).rejects.toThrow('db closed');
    expect(made).toEqual([]);
  });
});

/** The MCP server as registered: names, schemas and annotations. */
type Registered = Record<
  string,
  {
    inputSchema: { safeParse: (v: unknown) => { success: boolean } };
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }
>;
const registered = (): Registered => {
  const { root, processes, m, raw } = setup();
  const server = createTgServer({
    cwd: root,
    openTabs: () => [],
    processes: { ...processes, agent: m.agent(root) },
    processGuard: () => {
      throw new Error('registration should not call a tool');
    },
    threads: {} as TgThreads,
    threadGuard: () => {
      throw new Error('registration should not call a tool');
    },
  });
  m.close();
  raw.close();
  return (server.instance as unknown as { _registeredTools: Registered })._registeredTools;
};

describe('threadgarden tools: the MCP server', () => {
  it('registers exactly the tools TG_TOOL_NAMES names', () => {
    const names = Object.keys(registered()).map((n) => `mcp__${TG_SERVER}__${n}`);
    expect(names.sort()).toEqual([...TG_TOOL_NAMES].sort());
  });

  it('only auto-allows by name the read tools that give no output of a terminal or a thread', () => {
    // These are allowed for Threadgarden's own server only (`inThreadgarden`).
    const byServer = ['process_output', 'list_threads', 'read_thread'];
    const tools = registered();
    for (const [n, t] of Object.entries(tools)) {
      const full = `mcp__${TG_SERVER}__${n}`;
      expect(isTgReadTool(full)).toBe(
        t.annotations?.readOnlyHint === true && !byServer.includes(n),
      );
    }
    expect(TG_READ_TOOLS.every((n) => isThreadgardenTool(n))).toBe(true);
  });

  it('no look-alike name is a read tool', () => {
    for (const n of [
      'mcp__threadgarden_app__list_processes ',
      'mcp__threadgarden_app__List_processes',
      'mcp__threadgarden_app__list_processes__save_process',
      'mcp__threadgarden_app_x__list_processes',
      'mcp__threadgarden__list_processes',
      'mcp__threadgarden_app__save_process',
      'mcp__threadgarden_app__*',
      'mcp__threadgarden_app',
    ]) {
      expect(isTgReadTool(n)).toBe(false);
    }
  });

  it('schedule_followup takes whole minutes from 1 to a week only', () => {
    const s = registered().schedule_followup!.inputSchema;
    const ok = (minutes: unknown) => s.safeParse({ message: 'm', minutes }).success;
    expect(ok(1)).toBe(true);
    expect(ok(10080)).toBe(true);
    expect(ok(0)).toBe(false);
    expect(ok(10081)).toBe(false);
    expect(ok(1.5)).toBe(false);
    expect(ok(-5)).toBe(false);
    expect(ok('20')).toBe(false);
    expect(s.safeParse({ message: 'x'.repeat(10_001), minutes: 5 }).success).toBe(false);
  });

  it("save_process takes the panel's limits", () => {
    const s = registered().save_process!.inputSchema;
    expect(s.safeParse({ name: 'x'.repeat(PROCESS_NAME_MAX), command: 'c' }).success).toBe(true);
    expect(s.safeParse({ name: 'x'.repeat(PROCESS_NAME_MAX + 1), command: 'c' }).success).toBe(
      false,
    );
    expect(s.safeParse({ name: 'n', command: 'c'.repeat(SHELL_COMMAND_MAX + 1) }).success).toBe(
      false,
    );
  });

  it('order_processes needs at least one name', () => {
    const s = registered().order_processes!.inputSchema;
    expect(s.safeParse({ names: [] }).success).toBe(false);
    expect(s.safeParse({ names: ['a'] }).success).toBe(true);
  });
});
