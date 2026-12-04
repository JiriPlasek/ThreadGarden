import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ChatFiles, editsIn, type Transcripts } from '../../src/files/changes.js';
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
