import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FILE_TEXT_MAX } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { ChatFiles, editsIn, type Transcripts } from '../../src/files/changes.js';
import { GitError, runGit } from '../../src/files/git.js';
import { FILE_TABLES, FilesStore } from '../../src/files/store.js';
import { commitAll, git, hasGit, initRepo, put, tmpProject } from './helpers.js';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const iso = (at: number) => new Date(at).toISOString();

const assistant = (at: number, ...blocks: unknown[]) => ({
  type: 'assistant',
  uuid: `a-${at}-${Math.random()}`,
  session_id: 's',
  timestamp: iso(at),
  message: { role: 'assistant', content: blocks },
  parent_tool_use_id: null,
});
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
const result = (
  id: string,
  at: number,
  o: { error?: boolean; text?: string; toolUseResult?: unknown } = {},
) => ({
  type: 'user',
  uuid: `r-${id}`,
  session_id: 's',
  timestamp: iso(at),
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: o.text ?? 'ok', is_error: o.error }],
  },
  ...(o.toolUseResult === undefined ? {} : { tool_use_result: o.toolUseResult }),
  parent_tool_use_id: null,
});

const fakeTranscripts = (
  main: unknown[],
  agents: Record<string, unknown[]> = {},
  listed: string[] = [],
): Transcripts & { reads: string[] } => {
  const reads: string[] = [];
  return {
    reads,
    main: async () => {
      reads.push('main');
      return main;
    },
    listAgents: async () => listed,
    agent: async (_id, agentId) => {
      reads.push(agentId);
      return agents[agentId] ?? [];
    },
  };
};

const newStore = (): FilesStore => {
  const db = new DatabaseSync(':memory:');
  db.exec(FILE_TABLES);
  return new FilesStore(db);
};

const chatFiles = (
  transcripts: Transcripts,
  o: { store?: FilesStore; now?: () => number } = {},
): ChatFiles =>
  new ChatFiles({
    store: o.store ?? newStore(),
    transcripts,
    now: o.now ?? (() => T0 + 3_600_000),
  });

describe('editsIn', () => {
  it('finds Claude and Codex edit calls, failed ones marked, and the agents they name', () => {
    const msgs = [
      assistant(
        T0,
        use('e1', 'Edit', { file_path: '/p/a.ts', old_string: 'a', new_string: 'b' }),
        use('w1', 'Write', { file_path: '/p/new.ts', content: 'x' }),
        use('m1', 'MultiEdit', { file_path: '/p/m.ts', edits: [] }),
        use('n1', 'NotebookEdit', { notebook_path: '/p/n.ipynb' }),
        use('r1', 'Read', { file_path: '/p/read.ts' }),
        use('ag', 'Agent', { description: 'look' }),
      ),
      result('e1', T0 + 1, { error: true }),
      result('ag', T0 + 2, { text: 'done\nagentId: abc123 (for resuming)' }),
      assistant(
        T0 + 3,
        use('c1', 'CodexPatch', {
          type: 'fileChange',
          changes: [
            { path: '/p/added.rs', kind: { type: 'add' } },
            { path: '/p/gone.rs', kind: { type: 'delete' } },
            { path: '/p/moved.rs', kind: { type: 'update', move_path: '/p/moved2.rs' } },
            { path: 'rel.rs', kind: 'update' },
          ],
        }),
      ),
      result('c2', T0 + 4, { toolUseResult: { agentId: 'codex-child' } }),
    ];
    const { edits, agentIds } = editsIn(msgs);
    expect(edits.map((e) => [e.path, e.op, e.failed])).toEqual([
      ['/p/a.ts', 'edit', true],
      ['/p/new.ts', 'write', false],
      ['/p/m.ts', 'edit', false],
      ['/p/n.ipynb', 'edit', false],
      ['/p/added.rs', 'add', false],
      ['/p/gone.rs', 'delete', false],
      ['/p/moved.rs', 'delete', false],
      ['/p/moved2.rs', 'add', false],
      ['rel.rs', 'edit', false],
    ]);
    expect(edits[1]?.at).toBe(T0);
    expect(agentIds.sort()).toEqual(['abc123', 'codex-child']);
  });
});

describe('ChatFiles.changes: edited in this chat', () => {
  it('lists the files the chat and its sub-agents edited, newest first, inside the folder only', async () => {
    const root = tmpProject();
    put(root, 'src/a.ts', 'a');
    put(root, 'src/b.ts', 'b');
    put(root, 'src/sub.ts', 's');
    put(root, 'src/new.ts', 'n');
    const main = [
      assistant(T0, use('1', 'Edit', { file_path: path.join(root, 'src', 'a.ts') })),
      result('1', T0),
      assistant(T0 + 10, use('2', 'Write', { file_path: path.join(root, 'src', 'b.ts') })),
      // Outside the folder, and a failed edit: left out.
      assistant(T0 + 20, use('3', 'Edit', { file_path: '/elsewhere/x.ts' })),
      assistant(T0 + 30, use('4', 'Edit', { file_path: path.join(root, 'src', 'nope.ts') })),
      result('4', T0 + 30, { error: true }),
      // A worktree's edits show in "since start" once merged.
      assistant(
        T0 + 40,
        use('5', 'Edit', { file_path: path.join(root, '.claude', 'worktrees', 'w1', 'a.ts') }),
      ),
      assistant(T0 + 50, use('6', 'Agent', {})),
      result('6', T0 + 50, { text: 'agentId: agent1 (for resuming)' }),
      // Edited again later: its time is the latest edit's.
      assistant(T0 + 60, use('7', 'Edit', { file_path: path.join(root, 'src', 'a.ts') })),
    ];
    const agents = {
      agent1: [
        assistant(T0 + 55, use('s1', 'Edit', { file_path: path.join(root, 'src', 'sub.ts') })),
      ],
      // Only found through the subagents folder (a background agent).
      agent2: [assistant(T0 + 45, use('s2', 'Write', { file_path: 'src/new.ts' }))],
    };
    const files = chatFiles(fakeTranscripts(main, agents, ['agent2']));
    const { edited } = await files.changes('s', root);
    expect(edited.map((f) => [f.path, f.at])).toEqual([
      ['src/a.ts', T0 + 60],
      ['src/sub.ts', T0 + 55],
      ['src/new.ts', T0 + 45],
      ['src/b.ts', T0 + 10],
    ]);
    expect(edited.every((f) => f.change === 'modified')).toBe(true);
  });

  it('leaves out files inside a nested git worktree', async () => {
    const root = tmpProject();
    put(root, 'wt/.git', 'gitdir: /somewhere/.git/worktrees/wt\n');
    put(root, 'wt/a.ts');
    put(root, 'mod/.git', 'gitdir: ../.git/modules/mod\n');
    put(root, 'mod/b.ts');
    const main = [
      assistant(T0, use('1', 'Edit', { file_path: path.join(root, 'wt', 'a.ts') })),
      assistant(T0 + 1, use('2', 'Edit', { file_path: path.join(root, 'mod', 'b.ts') })),
    ];
    const { edited } = await chatFiles(fakeTranscripts(main)).changes('s', root);
    expect(edited.map((f) => f.path)).toEqual(['mod/b.ts']);
  });

  it('marks deleted and added files', async () => {
    const root = tmpProject();
    put(root, 'added.rs', 'fn main() {}');
    const main = [
      assistant(
        T0,
        use('c', 'CodexPatch', {
          changes: [
            { path: path.join(root, 'added.rs'), kind: { type: 'add' } },
            { path: path.join(root, 'gone.rs'), kind: { type: 'delete' } },
          ],
        }),
      ),
      assistant(T0 + 1, use('e', 'Edit', { file_path: path.join(root, 'removed-later.ts') })),
    ];
    const { edited } = await chatFiles(fakeTranscripts(main)).changes('s', root);
    expect(Object.fromEntries(edited.map((f) => [f.path, f.change]))).toEqual({
      'added.rs': 'added',
      'gone.rs': 'deleted',
      'removed-later.ts': 'deleted',
    });
  });

  it("answers NOT_FOUND when the chat's folder is gone", async () => {
    const root = tmpProject();
    await expect(
      chatFiles(fakeTranscripts([])).changes('s', path.join(root, 'gone')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reads the transcript once while it has not changed', async () => {
    const root = tmpProject();
    const t = fakeTranscripts([]);
    let rev = 'r1';
    const files = new ChatFiles({
      store: newStore(),
      transcripts: t,
      now: () => T0,
      revision: () => rev,
    });
    await files.changes('s', root);
    await files.changes('s', root);
    expect(t.reads.filter((r) => r === 'main')).toHaveLength(1);
    rev = 'r2';
    await files.changes('s', root);
    expect(t.reads.filter((r) => r === 'main')).toHaveLength(2);
  });
});

describe.skipIf(!hasGit)('ChatFiles.changes: since this chat started', () => {
  it('is null outside a git repo', async () => {
    const root = tmpProject();
    expect((await chatFiles(fakeTranscripts([])).changes('s', root)).sinceStart).toBeNull();
  });

  it('records the start commit the first time and lists everything changed since', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'a.ts', 'a\n');
    put(root, 'b.ts', 'b\n');
    put(root, 'gone.ts', 'g\n');
    put(root, '.gitignore', 'dist/\n');
    const start = commitAll(root);
    const store = newStore();
    let now = T0;
    const first = await chatFiles(fakeTranscripts([]), { store, now: () => now }).changes(
      's',
      root,
    );
    expect(first.sinceStart).toEqual({ commit: start, since: T0, files: [] });

    // Committed since (a merged worktree), uncommitted, untracked, deleted; ignored left out.
    put(root, 'a.ts', 'a2\n');
    commitAll(root, 'merge');
    put(root, 'b.ts', 'b2\n');
    put(root, 'new.ts', 'n\n');
    put(root, 'dist/out.js', 'x');
    rmSync(path.join(root, 'gone.ts'));
    now = T0 + 1000;
    // A new instance on the same database: the start survives a restart.
    const later = await chatFiles(fakeTranscripts([]), { store, now: () => now }).changes(
      's',
      root,
    );
    expect(later.sinceStart?.commit).toBe(start);
    expect(later.sinceStart?.since).toBe(T0);
    expect(
      Object.fromEntries((later.sinceStart?.files ?? []).map((f) => [f.path, f.change])),
    ).toEqual({ 'a.ts': 'modified', 'b.ts': 'modified', 'new.ts': 'added', 'gone.ts': 'deleted' });
  });

  it("takes the commit checked out at the chat's first turn", async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'a.ts', 'a\n');
    const start = commitAll(root);
    const store = newStore();
    const files = chatFiles(fakeTranscripts([]), { store, now: () => T0 });
    await files.noteStart('s', root);
    put(root, 'a.ts', 'changed\n');
    commitAll(root, 'later');
    const { sinceStart } = await files.changes('s', root);
    expect(sinceStart?.commit).toBe(start);
    expect(sinceStart?.files.map((f) => f.path)).toEqual(['a.ts']);
  });

  it('lists paths relative to a chat folder below the repo top', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'app/src/a.ts', 'a\n');
    put(root, 'other/b.ts', 'b\n');
    commitAll(root);
    const files = chatFiles(fakeTranscripts([]));
    const cwd = path.join(root, 'app');
    await files.changes('s', cwd);
    put(root, 'app/src/a.ts', 'a2\n');
    put(root, 'other/b.ts', 'b2\n');
    const { sinceStart } = await files.changes('s', cwd);
    expect(sinceStart?.files.map((f) => f.path)).toEqual(['src/a.ts']);
  });
});

describe('ChatFiles.close', () => {
  it('waits for a git run under way and starts nothing after', async () => {
    let finish: () => void = () => {};
    const calls: string[][] = [];
    const store = newStore();
    const files = new ChatFiles({
      store,
      transcripts: fakeTranscripts([]),
      now: () => T0,
      git: (args) => {
        calls.push(args);
        return new Promise<Buffer>((resolve) => {
          finish = () => resolve(Buffer.from('true\n'));
        });
      },
    });
    void files.noteStart('s', '/wobble');
    let closed = false;
    const closing = files.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    finish();
    // rev-parse HEAD follows the repo check; it too is waited for.
    while (calls.length < 2) await new Promise((r) => setTimeout(r, 5));
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(closed).toBe(true);
    // Closing: nothing recorded, nothing more started.
    expect(store.start('s')).toBeUndefined();
    const before = calls.length;
    await files.noteStart('s2', '/wobble');
    expect(calls.length).toBe(before);
  });
});

describe('ChatFiles.baseline', () => {
  it("prefers what the agent recorded as the original over the service's snapshot", async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'before\n');
    const files = chatFiles(fakeTranscripts([]));
    files.noteLive(
      's',
      root,
      assistant(
        T0,
        use('t1', 'Edit', { file_path: file, old_string: 'before', new_string: 'after' }),
      ),
    );
    await files.idle();
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toEqual({
      kind: 'text',
      content: 'before\n',
      lossy: false,
    });
    writeFileSync(file, 'after\n');
    // The tool's own record of the original (here different, to tell them apart).
    files.noteLive(
      's',
      root,
      result('t1', T0 + 1, {
        toolUseResult: { filePath: file, originalFile: 'recorded original\n' },
      }),
    );
    await files.idle();
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toMatchObject({
      content: 'recorded original\n',
    });
    // A later edit never replaces the first one's baseline.
    files.noteLive(
      's',
      root,
      assistant(
        T0 + 2,
        use('t2', 'Edit', { file_path: file, old_string: 'after', new_string: 'x' }),
      ),
    );
    files.noteLive(
      's',
      root,
      result('t2', T0 + 3, { toolUseResult: { filePath: file, originalFile: 'after\n' } }),
    );
    await files.idle();
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toMatchObject({
      content: 'recorded original\n',
    });
  });

  it('takes no snapshot when the edit already happened, and an absent one for a new file', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'already after\n');
    const files = chatFiles(fakeTranscripts([]));
    files.noteLive(
      's',
      root,
      assistant(
        T0,
        use('t1', 'Edit', { file_path: file, old_string: 'before', new_string: 'after' }),
      ),
    );
    files.noteLive(
      's',
      root,
      assistant(T0, use('t2', 'Write', { file_path: path.join(root, 'new.ts'), content: 'n' })),
    );
    await files.idle();
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toEqual({ kind: 'unknown' });
    expect(await files.baseline('s', root, 'new.ts', 'edited')).toEqual({ kind: 'absent' });
    // A new file in a new folder: new too.
    files.noteLive(
      's',
      root,
      assistant(
        T0,
        use('t3', 'Write', { file_path: path.join(root, 'lib', 'x.ts'), content: 'x' }),
      ),
    );
    await files.idle();
    put(root, 'lib/x.ts', 'x');
    expect(await files.baseline('s', root, 'lib/x.ts', 'edited')).toEqual({ kind: 'absent' });
  });

  it.skipIf(!hasGit)('falls back to the start commit, then says unknown', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'a.ts', 'committed\n');
    put(root, 'win.txt', 'one\r\ntwo\r\n');
    commitAll(root);
    put(root, 'a.ts', 'edited\n');
    put(root, 'untracked.ts', 'u\n');
    const main = [
      assistant(T0, use('1', 'Edit', { file_path: path.join(root, 'a.ts') })),
      assistant(T0, use('2', 'Edit', { file_path: path.join(root, 'untracked.ts') })),
      assistant(T0, use('3', 'Write', { file_path: path.join(root, 'brand-new.ts') })),
    ];
    put(root, 'brand-new.ts', 'b\n');
    const files = chatFiles(fakeTranscripts(main));
    await files.changes('s', root);
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toEqual({
      kind: 'text',
      content: 'committed\n',
      lossy: false,
    });
    // Not in git but edited first: it existed before, its content unknown.
    expect(await files.baseline('s', root, 'untracked.ts', 'edited')).toEqual({ kind: 'unknown' });
    // Written first and not in git: new.
    expect(await files.baseline('s', root, 'brand-new.ts', 'edited')).toEqual({ kind: 'absent' });
    expect(await files.baseline('s', root, 'win.txt', 'sinceStart')).toEqual({
      kind: 'text',
      content: 'one\r\ntwo\r\n',
      lossy: false,
    });
    expect(await files.baseline('s', root, 'brand-new.ts', 'sinceStart')).toEqual({
      kind: 'absent',
    });
  });

  it('is unknown outside a repo with nothing recorded', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'x');
    const main = [assistant(T0, use('1', 'Edit', { file_path: path.join(root, 'a.ts') }))];
    const files = chatFiles(fakeTranscripts(main));
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toEqual({ kind: 'unknown' });
    expect(await files.baseline('s', root, 'a.ts', 'sinceStart')).toEqual({ kind: 'unknown' });
  });

  // A file deleted with its folder can still be diffed: baselines don't need the disk.
  it.skipIf(!hasGit)('answers for a file whose folder is gone', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'lib/old/a.ts', 'committed\n');
    commitAll(root);
    const main = [assistant(T0, use('1', 'Edit', { file_path: path.join(root, 'lib/old/a.ts') }))];
    const files = chatFiles(fakeTranscripts(main));
    await files.changes('s', root);
    rmSync(path.join(root, 'lib'), { recursive: true });
    for (const source of ['edited', 'sinceStart'] as const) {
      expect(await files.baseline('s', root, 'lib/old/a.ts', source)).toMatchObject({
        kind: 'text',
        content: 'committed\n',
      });
    }
    await expect(files.baseline('s', root, '../x.ts', 'edited')).rejects.toMatchObject({
      code: 'OUTSIDE_PROJECT',
    });
  });

  it.skipIf(!hasGit)(
    'caps what git hands back for a baseline: TOO_LARGE past the text limit',
    async () => {
      const root = tmpProject();
      initRepo(root);
      put(root, 'a.ts', 'x'.repeat(200));
      commitAll(root);
      const asked: (number | undefined)[] = [];
      const files = new ChatFiles({
        store: newStore(),
        transcripts: fakeTranscripts([]),
        now: () => T0,
        // A filter (LFS, say) can hand back far more than the blob's size: here, past 100 bytes.
        git: (args, cwd, opts) => {
          if (!args.includes('--filters')) return runGit(args, cwd, opts);
          asked.push(opts?.maxBytes);
          return runGit(args, cwd, { ...opts, maxBytes: 100 });
        },
      });
      await files.changes('s', root);
      await expect(files.baseline('s', root, 'a.ts', 'sinceStart')).rejects.toMatchObject({
        code: 'TOO_LARGE',
      });
      expect(asked).toEqual([FILE_TEXT_MAX]);
    },
  );

  it.skipIf(!hasGit)("the start commit's version when the repo has a CRLF checkout", async () => {
    const root = tmpProject();
    initRepo(root);
    git(root, 'config', 'core.autocrlf', 'true');
    put(root, 'a.txt', 'one\r\ntwo\r\n');
    // Added with autocrlf on: git keeps LF.
    git(root, '-c', 'core.autocrlf=true', 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    expect(git(root, 'cat-file', 'blob', 'HEAD:a.txt')).toBe('one\ntwo\n');
    const files = chatFiles(fakeTranscripts([]));
    await files.changes('s', root);
    // Stored with LF in git, checked out with CRLF: the baseline matches the checkout.
    expect(await files.baseline('s', root, 'a.txt', 'sinceStart')).toMatchObject({
      content: 'one\r\ntwo\r\n',
    });
  });
});

describe.skipIf(!hasGit)('ChatFiles: the start commit when git fails', () => {
  it('keeps the recorded start when git cannot tell whether it is there', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'a.ts', 'a\n');
    const start = commitAll(root);
    const store = newStore();
    await chatFiles(fakeTranscripts([]), { store }).changes('s', root);
    put(root, 'a.ts', 'b\n');
    commitAll(root, 'later');
    // Busy (or timed out): no answer, not "missing".
    const busy = new ChatFiles({
      store,
      transcripts: fakeTranscripts([]),
      now: () => T0,
      git: (args, cwd, opts) =>
        args[0] === 'cat-file' && args[1] === '-e'
          ? Promise.reject(new GitError('git is busy', null, '', 'busy'))
          : runGit(args, cwd, opts),
    });
    expect((await busy.changes('s', root)).sinceStart?.commit).toBe(start);
    expect(store.start('s')?.commit).toBe(start);
  });

  it('starts again from HEAD when the recorded commit is really gone', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'a.ts', 'a\n');
    const head = commitAll(root);
    const store = newStore();
    store.setStart('s', 'f'.repeat(40), T0);
    const { sinceStart } = await chatFiles(fakeTranscripts([]), { store }).changes('s', root);
    expect(sinceStart?.commit).toBe(head);
  });
});

describe('ChatFiles: live turns', () => {
  it("reads a live chat's transcript again when it sees an edit, not on every message", async () => {
    const root = tmpProject();
    const t = fakeTranscripts([]);
    const files = new ChatFiles({
      store: newStore(),
      transcripts: t,
      now: () => T0,
      revision: () => 'unchanged',
    });
    const reads = () => t.reads.filter((r) => r === 'main').length;
    await files.changes('s', root);
    files.noteLive('s', root, assistant(T0, { type: 'text', text: 'thinking' }));
    await files.changes('s', root);
    expect(reads()).toBe(1);
    files.noteLive(
      's',
      root,
      assistant(T0, use('t1', 'Edit', { file_path: path.join(root, 'a.ts'), old_string: 'x' })),
    );
    await files.idle();
    await files.changes('s', root);
    expect(reads()).toBe(2);
    files.forget('s');
    await files.changes('s', root);
    expect(reads()).toBe(3);
  });

  it("keeps the first edit's baseline when two quick edits' snapshots race", async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'one\n');
    const files = chatFiles(fakeTranscripts([]));
    files.noteLive(
      's',
      root,
      assistant(T0, use('t1', 'Edit', { file_path: file, old_string: 'one', new_string: 'two' })),
    );
    // The first edit ran before its snapshot read the file; the second comes at once.
    writeFileSync(file, 'two\n');
    files.noteLive(
      's',
      root,
      assistant(T0, use('t2', 'Edit', { file_path: file, old_string: 'two', new_string: '3' })),
    );
    await files.idle();
    // Not the file after the first edit.
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toEqual({ kind: 'unknown' });
    const record = (id: string, original: string) =>
      result(id, T0 + 1, { toolUseResult: { filePath: file, originalFile: original } });
    files.noteLive('s', root, record('t1', 'one\n'));
    files.noteLive('s', root, record('t2', 'two\n'));
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toMatchObject({ content: 'one\n' });
  });

  it('tells when a live call that may make a file has its result', async () => {
    const root = tmpProject();
    const made: string[] = [];
    const files = new ChatFiles({
      store: newStore(),
      transcripts: fakeTranscripts([]),
      now: () => T0,
      onFileWritten: (cwd) => made.push(cwd),
    });
    const file = path.join(root, 'libs/x/New.tsx');
    files.noteLive('s', root, assistant(T0, use('t1', 'Write', { file_path: file, content: 'x' })));
    files.noteLive(
      's',
      root,
      assistant(T0, use('t2', 'Edit', { file_path: file, old_string: 'x', new_string: 'y' })),
    );
    expect(made).toEqual([]); // not before the tool has run
    files.noteLive('s', root, result('t2', T0 + 1));
    expect(made).toEqual([]); // an edit makes no file
    files.noteLive('s', root, result('t1', T0 + 1));
    files.noteLive('s', root, result('t1', T0 + 2)); // told once
    expect(made).toEqual([root]);
    const patch = (kind: unknown) => ({ changes: [{ path: file, kind }] });
    files.noteLive('s', root, assistant(T0, use('t3', 'CodexPatch', patch('add'))));
    files.noteLive('s', root, result('t3', T0 + 3));
    expect(made).toEqual([root, root]);
    // A Codex move makes a file too.
    const move = patch({ type: 'update', move_path: path.join(root, 'Moved.tsx') });
    files.noteLive('s', root, assistant(T0, use('t4', 'CodexPatch', move)));
    files.noteLive('s', root, result('t4', T0 + 4));
    expect(made).toEqual([root, root, root]);
    await files.idle();
  });

  it("stops keeping snapshots past a chat's byte cap", async () => {
    const root = tmpProject();
    const a = put(root, 'a.ts', '123456\n');
    const b = put(root, 'b.ts', 'abcdef\n');
    const files = new ChatFiles({
      store: newStore(),
      transcripts: fakeTranscripts([]),
      now: () => T0,
      maxBaselineBytes: 10,
    });
    files.noteLive('s', root, assistant(T0, use('t1', 'Edit', { file_path: a, old_string: '1' })));
    await files.idle();
    files.noteLive('s', root, assistant(T0, use('t2', 'Edit', { file_path: b, old_string: 'a' })));
    await files.idle();
    expect(await files.baseline('s', root, 'a.ts', 'edited')).toMatchObject({ kind: 'text' });
    expect(await files.baseline('s', root, 'b.ts', 'edited')).toEqual({ kind: 'unknown' });
  });
});

describe('ChatFiles: long lists', () => {
  it('keeps the newest edited files when there are more than the list holds', async () => {
    const root = tmpProject();
    const names = ['old.ts', 'mid.ts', 'new.ts'];
    for (const n of names) put(root, n);
    const main = names.map((n, i) =>
      assistant(T0 + i * 1000, use(`t${i}`, 'Edit', { file_path: path.join(root, n) })),
    );
    const files = new ChatFiles({
      store: newStore(),
      transcripts: fakeTranscripts(main),
      now: () => T0,
      listMax: 2,
    });
    expect((await files.changes('s', root)).edited.map((f) => f.path)).toEqual([
      'new.ts',
      'mid.ts',
    ]);
  });

  it.skipIf(!hasGit)('keeps the newest changes since start when there are more', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'keep.ts');
    commitAll(root);
    const files = new ChatFiles({
      store: newStore(),
      transcripts: fakeTranscripts([]),
      now: () => T0,
      listMax: 2,
    });
    await files.changes('s', root);
    const s = Math.floor(Date.now() / 1000);
    // Named so that their order by name is not their order by time.
    ['b-new.ts', 'a-mid.ts', 'c-old.ts'].forEach((n, i) => {
      const p = put(root, n);
      utimesSync(p, s - i * 100, s - i * 100);
    });
    const { sinceStart } = await files.changes('s', root);
    expect(sinceStart?.files.map((f) => f.path)).toEqual(['b-new.ts', 'a-mid.ts']);
  });
});

describe.skipIf(!hasGit)('ChatFiles.changes: a change undone', () => {
  /** A repo with `a.ts` committed, and a chat that started there. */
  const started = async (o: { main?: unknown[] } = {}) => {
    const root = tmpProject();
    initRepo(root);
    const file = put(root, 'a.ts', 'committed\n');
    put(root, 'keep.ts', 'k\n');
    commitAll(root);
    const main = o.main ?? [];
    const files = chatFiles(fakeTranscripts(main));
    await files.noteStart('s', root);
    return { root, file, files, main };
  };
  const listed = async (files: ChatFiles, root: string) => {
    const c = await files.changes('s', root);
    return { edited: c.edited.map((f) => f.path), since: c.sinceStart?.files.map((f) => f.path) };
  };

  it('drops a file Claude reverted', async () => {
    const { root, file, files, main } = await started();
    const edit = (id: string, at: number, from: string, to: string) => {
      const call = assistant(at, use(id, 'Edit', { file_path: file, old_string: from }));
      const done = result(id, at + 1, {
        toolUseResult: { filePath: file, originalFile: `${from}\n` },
      });
      main.push(call, done);
      files.noteLive('s', root, call);
      writeFileSync(file, `${to}\n`);
      files.noteLive('s', root, done);
    };
    edit('t1', T0, 'committed', 'changed');
    await files.idle();
    expect(await listed(files, root)).toEqual({ edited: ['a.ts'], since: ['a.ts'] });
    edit('t2', T0 + 10, 'changed', 'committed');
    await files.idle();
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  it('drops a file edited back by hand', async () => {
    const main = [assistant(T0, use('1', 'Edit', { file_path: 'a.ts' }))];
    const { root, file, files } = await started({ main });
    writeFileSync(file, 'changed\n');
    expect(await listed(files, root)).toEqual({ edited: ['a.ts'], since: ['a.ts'] });
    writeFileSync(file, 'committed\n');
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  it('drops a file restored with git', async () => {
    const main = [assistant(T0, use('1', 'Edit', { file_path: 'a.ts' }))];
    const { root, file, files } = await started({ main });
    writeFileSync(file, 'changed\n');
    git(root, 'add', 'a.ts');
    expect(await listed(files, root)).toEqual({ edited: ['a.ts'], since: ['a.ts'] });
    git(root, 'checkout', 'HEAD', '--', 'a.ts');
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  it('drops a new file deleted again, staged or not', async () => {
    const main = [
      assistant(T0, use('1', 'Write', { file_path: 'new.ts', content: 'n\n' })),
      assistant(T0 + 1, use('2', 'Write', { file_path: 'staged.ts', content: 's\n' })),
    ];
    const { root, files } = await started({ main });
    const a = put(root, 'new.ts', 'n\n');
    const b = put(root, 'staged.ts', 's\n');
    git(root, 'add', 'staged.ts');
    expect(await listed(files, root)).toEqual({
      edited: ['staged.ts', 'new.ts'],
      since: expect.arrayContaining(['new.ts', 'staged.ts']),
    });
    rmSync(a);
    rmSync(b);
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  it('drops a new file Claude made and deleted in a live turn', async () => {
    const { root, files, main } = await started();
    const p = path.join(root, 'live.ts');
    const call = assistant(T0, use('t1', 'Write', { file_path: p, content: 'x' }));
    main.push(call);
    files.noteLive('s', root, call);
    await files.idle();
    writeFileSync(p, 'x');
    expect((await listed(files, root)).edited).toEqual(['live.ts']);
    rmSync(p);
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  it('drops a CRLF file reverted, whatever line endings its record has', async () => {
    const root = tmpProject();
    initRepo(root);
    const file = put(root, 'win.txt', 'one\r\ntwo\r\n');
    commitAll(root);
    const call = assistant(T0, use('t1', 'Edit', { file_path: file, old_string: 'two' }));
    // The agent's record of the original with plain line breaks.
    const done = result('t1', T0 + 1, {
      toolUseResult: { filePath: file, originalFile: 'one\ntwo\n' },
    });
    const files = chatFiles(fakeTranscripts([call, done]));
    await files.noteStart('s', root);
    files.noteLive('s', root, call);
    writeFileSync(file, 'one\r\n2\r\n');
    files.noteLive('s', root, done);
    await files.idle();
    expect(await listed(files, root)).toEqual({ edited: ['win.txt'], since: ['win.txt'] });
    writeFileSync(file, 'one\r\ntwo\r\n');
    expect(await listed(files, root)).toEqual({ edited: [], since: [] });
  });

  /** A live edit of `rel`: its snapshot taken, and `record` (the agent's original) when given. */
  const liveEdit = async (
    files: ChatFiles,
    main: unknown[],
    root: string,
    rel: string,
    o: { old: string; after: string | Buffer; record?: string },
  ) => {
    const file = path.join(root, rel);
    const call = assistant(T0, use(`t-${rel}`, 'Edit', { file_path: file, old_string: o.old }));
    main.push(call);
    files.noteLive('s', root, call);
    await files.idle();
    writeFileSync(file, o.after);
    if (o.record !== undefined) {
      const done = result(`t-${rel}`, T0 + 1, {
        toolUseResult: { filePath: file, originalFile: o.record },
      });
      main.push(done);
      files.noteLive('s', root, done);
    }
  };

  it('keeps a real change to a file that is not UTF-8, whatever its baseline', async () => {
    const { root, files, main } = await started();
    // cp1250: "ahoj č" made "ahoj ř", the same size.
    const before = Buffer.from('ahoj \xe8\n', 'latin1');
    const after = Buffer.from('ahoj \xf8\n', 'latin1');
    put(root, 'snap.txt', before);
    put(root, 'rec.txt', before);
    put(root, 'committed.txt', before);
    commitAll(root, 'cp1250');
    await files.noteStart('s', root);
    await liveEdit(files, main, root, 'snap.txt', { old: 'ahoj', after });
    // The agent read it as UTF-8: its bad byte came out as U+FFFD.
    await liveEdit(files, main, root, 'rec.txt', { old: 'ahoj', after, record: 'ahoj �\n' });
    main.push(assistant(T0 + 2, use('g', 'Edit', { file_path: 'committed.txt' })));
    put(root, 'committed.txt', after);
    await files.idle();
    expect((await listed(files, root)).edited?.sort()).toEqual([
      'committed.txt',
      'rec.txt',
      'snap.txt',
    ]);
  });

  it("reads CRLF as LF only against the agent's record; git and snapshots need the same bytes", async () => {
    const { root, files, main } = await started();
    put(root, 'snap.txt', 'one\ntwo\n');
    put(root, 'git.txt', 'one\ntwo\n');
    put(root, 'rec.txt', 'one\ntwo\n');
    commitAll(root, 'lf');
    // Each converted to CRLF, nothing else changed.
    await liveEdit(files, main, root, 'snap.txt', { old: 'one', after: 'one\r\ntwo\r\n' });
    await liveEdit(files, main, root, 'rec.txt', {
      old: 'one',
      after: 'one\r\ntwo\r\n',
      record: 'one\ntwo\n',
    });
    main.push(assistant(T0 + 2, use('g', 'Edit', { file_path: 'git.txt' })));
    put(root, 'git.txt', 'one\r\ntwo\r\n');
    await files.idle();
    const now = await listed(files, root);
    // Git would commit the conversion: both lists say so.
    expect(now.edited?.sort()).toEqual(['git.txt', 'snap.txt']);
    expect(now.since?.sort()).toEqual(['git.txt', 'rec.txt', 'snap.txt']);
  });

  it('a CRLF checkout put back, and a chat folder below the repo top, match the start commit', async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'app/win.txt', 'one\ntwo\n');
    commitAll(root);
    git(root, 'config', 'core.autocrlf', 'true');
    const file = put(root, 'app/win.txt', 'one\r\ntwo\r\n');
    const cwd = path.join(root, 'app');
    const files = chatFiles(
      fakeTranscripts([assistant(T0, use('1', 'Edit', { file_path: 'win.txt' }))]),
    );
    await files.noteStart('s', cwd);
    writeFileSync(file, 'one\r\n2\r\n');
    expect(await listed(files, cwd)).toEqual({ edited: ['win.txt'], since: ['win.txt'] });
    writeFileSync(file, 'one\r\ntwo\r\n');
    expect(await listed(files, cwd)).toEqual({ edited: [], since: [] });
  });

  it('hashes every file against the start commit in one git run', async () => {
    const root = tmpProject();
    initRepo(root);
    const names = ['a.ts', 'b c.ts', 'sub/d.ts'];
    for (const n of names) put(root, n, `${n}\n`);
    commitAll(root);
    const runs: string[][] = [];
    const files = new ChatFiles({
      store: newStore(),
      transcripts: fakeTranscripts(
        names.map((n, i) => assistant(T0 + i, use(`${i}`, 'Edit', { file_path: n }))),
      ),
      now: () => T0,
      git: (args, cwd, opts) => {
        runs.push(args);
        return runGit(args, cwd, opts);
      },
    });
    for (const n of names) put(root, n, 'changed\n');
    put(root, 'b c.ts', 'b c.ts\n');
    expect((await files.changes('s', root)).edited.map((f) => f.path).sort()).toEqual([
      'a.ts',
      'sub/d.ts',
    ]);
    expect(runs.filter((a) => a[0] === 'hash-object')).toHaveLength(1);
    expect(runs.some((a) => a.includes('--filters'))).toBe(false);
  });

  it('keeps a file whose earlier version is unknown, and one still changed', async () => {
    const main = [
      assistant(T0, use('1', 'Edit', { file_path: 'untracked.ts' })),
      assistant(T0 + 1, use('2', 'Edit', { file_path: 'a.ts' })),
    ];
    const { root, file, files } = await started({ main });
    put(root, 'untracked.ts', 'u\n');
    writeFileSync(file, 'committed\nmore\n');
    expect((await listed(files, root)).edited).toEqual(['a.ts', 'untracked.ts']);
  });
});
