import { GIT_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { diffSourceText, isGitSource } from '../../src/lib/files/diff-source';
import { GitDiffDoc } from '../../src/lib/git/git-diff-doc.svelte';
import { GitStatuses, gitStatuses } from '../../src/lib/git/git-status.svelte';
import {
  WORKSPACES_KEY,
  WorkspacesState,
  gitDiffTab,
  isPathTab,
} from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from '../files/fake-api';
import { GitStub } from './stub';

const CHAT = 'pc/s1';
const KEY = 'wobble-id/s1';
const flush = () => new Promise((r) => setTimeout(r, 5));

const make = (stored: unknown = null) => {
  const f = fakeApi({ 'uiState.get': () => ({ value: stored }) });
  const ws = new WorkspacesState();
  ws.init(f.api, {
    apiFor: () => f.api,
    supports: () => true,
    ask: async () => true,
    saveDelayMs: 0,
  });
  return { ws, ...f };
};

const twenty = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

/** A repository with `app/src/a.ts` changed in two places, unstaged; the chat in `app`. */
const repo = (o: { chatPrefix?: string } = {}) => {
  const stub = new GitStub({
    chatPrefix: o.chatPrefix ?? 'app',
    files: { 'app/src/a.ts': twenty, 'lib/b.ts': twenty },
  });
  stub.write(
    'app/src/a.ts',
    twenty.replace('line 2\n', 'line two\n').replace('line 18\n', 'eighteen\n'),
  );
  const statuses = new GitStatuses();
  statuses.init({ apiFor: () => stub.api, supports: () => true, machineName: () => 'wobble' });
  const ask = vi.fn(async () => true);
  const doc = (path: string, source: GitDiffDoc['source'], orig?: string) =>
    new GitDiffDoc({
      api: () => stub.api,
      sessionId: 's1',
      chatKey: KEY,
      path,
      source,
      ...(orig ? { orig } : {}),
      statuses,
      ask,
    });
  return { stub, statuses, ask, doc };
};

describe('git diff sources', () => {
  it('tells git sources from the files ones, and names each', () => {
    expect(isGitSource('git:unstaged')).toBe(true);
    expect(isGitSource('git:staged')).toBe(true);
    expect(isGitSource('git:commit:abc1234')).toBe(true);
    expect(isGitSource('git:commit:')).toBe(false);
    expect(isGitSource('git:commit:XYZ!')).toBe(false);
    expect(isGitSource('edited')).toBe(false);
    expect(isGitSource('sinceStart')).toBe(false);
    expect(diffSourceText('edited')).toBe('Edited in this chat');
    expect(diffSourceText('sinceStart')).toBe('Since this chat started');
    expect(diffSourceText('git:unstaged')).toBe('Unstaged');
    expect(diffSourceText('git:staged')).toBe('Staged');
    expect(diffSourceText('git:commit:0123456789abcdef')).toBe('Commit 0123456');
  });
});

describe('git diff tabs in a chat workspace', () => {
  it('opens one tab per file and source, apart from the files diffs', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const u = w.openGitDiff({ path: 'app/src/a.ts', source: 'git:unstaged' });
    const s = w.openGitDiff({ path: 'app/src/a.ts', source: 'git:staged' });
    const e = w.open({ kind: 'diff', path: 'src/a.ts', source: 'edited' });
    expect(new Set([u, s, e]).size).toBe(3);
    expect(u).toBe('diff:git:unstaged:app/src/a.ts');
    expect(w.openGitDiff({ path: 'app/src/a.ts', source: 'git:unstaged' })).toBe(u);
    expect(w.diff(u)).toBeInstanceOf(GitDiffDoc);
    expect(w.diff(e)).not.toBeInstanceOf(GitDiffDoc);
  });

  it('a commit diff of a rename keeps where the file came from', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const id = w.openGitDiff({ path: 'b.ts', orig: 'a.ts', source: 'git:commit:abc1234' });
    expect(w.tabs.find((t) => t.id === id)).toEqual({
      id,
      kind: 'diff',
      path: 'b.ts',
      orig: 'a.ts',
      source: 'git:commit:abc1234',
    });
    expect((w.diff(id) as GitDiffDoc).orig).toBe('a.ts');
    // `orig` belongs to a commit's diff only.
    expect(gitDiffTab({ path: 'b.ts', orig: 'a.ts', source: 'git:staged' })).toEqual({
      kind: 'diff',
      path: 'b.ts',
      source: 'git:staged',
    });
  });

  it('saves them like the other diff tabs and restores them, skipping damaged ones', async () => {
    const { ws, calls } = make();
    const w = ws.of(CHAT);
    w.openGitDiff({ path: 'app/a.ts', source: 'git:staged' });
    w.openGitDiff({ path: 'b.ts', orig: 'a.ts', source: 'git:commit:abc1234' });
    await flush();
    const saved = calls('uiState.set').at(-1)! as { key: string; value: Record<string, unknown> };
    expect(saved.key).toBe(WORKSPACES_KEY);
    const stored = saved.value[CHAT] as { tabs: unknown[] };
    expect(stored.tabs).toEqual([
      { kind: 'diff', path: 'app/a.ts', source: 'git:staged' },
      { kind: 'diff', path: 'b.ts', orig: 'a.ts', source: 'git:commit:abc1234' },
    ]);

    const again = make({
      [CHAT]: {
        ...stored,
        tabs: [
          ...stored.tabs,
          { kind: 'diff', path: 'c.ts', source: 'git:commit:nope!' },
          { kind: 'diff', path: 'c.ts', source: 'git:somewhere' },
          { kind: 'diff', path: 'c.ts', source: 'git:unstaged', orig: 7 },
        ],
      },
    });
    await again.ws.restore();
    expect(again.ws.of(CHAT).tabs.map((t) => t.id)).toEqual([
      'chat',
      'diff:git:staged:app/a.ts',
      'diff:git:commit:abc1234:b.ts',
      'diff:git:unstaged:c.ts',
    ]);
  });

  it("doesn't watch them, nor move them before git says where the chat's folder is", async () => {
    const { ws, calls } = make();
    const w = ws.of(CHAT);
    w.open({ kind: 'file', path: 'a.ts' });
    const g = w.openGitDiff({ path: 'app/a.ts', source: 'git:unstaged' });
    await flush();
    expect(calls('files.watch').at(-1)).toEqual({ sessionId: 's1', paths: ['a.ts'] });
    expect(w.pathsUnder('app')).toEqual([]);
    w.closePaths('app');
    expect(w.tabs.some((t) => t.id === g)).toBe(true);
    const move = w.movePaths('app', 'pp');
    expect('blocked' in move).toBe(false);
    expect(w.tabs.some((t) => t.id === g)).toBe(true);
  });

  /** The chat `CHAT` in folder `app` of its repository, as `git.status` says. */
  const inApp = async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    gitStatuses.of(CHAT).status = await stub.api.request('git.status', { sessionId: 's1' });
    return () => gitStatuses.keep([]);
  };

  it('an unstaged diff follows a rename in the Files tree; staged and commit ones stay', async () => {
    const done = await inApp();
    const { ws } = make();
    const w = ws.of(CHAT);
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:unstaged' });
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:staged' });
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:commit:abc1234' });
    w.openGitDiff({ path: 'lib/b.ts', source: 'git:unstaged' });
    const move = w.movePaths('src', 'source');
    expect('blocked' in move).toBe(false);
    expect(w.tabs.map((t) => t.id)).toEqual([
      'chat',
      'diff:git:unstaged:app/source/a.ts',
      'diff:git:staged:app/src/a.ts',
      'diff:git:commit:abc1234:app/src/a.ts',
      'diff:git:unstaged:lib/b.ts',
    ]);
    const moved = w.diff('diff:git:unstaged:app/source/a.ts') as GitDiffDoc;
    expect(moved).toBeInstanceOf(GitDiffDoc);
    expect(moved.path).toBe('app/source/a.ts');
    done();
  });

  it('an unstaged diff closes when the Files tree deletes its file; staged and commit ones stay', async () => {
    const done = await inApp();
    const { ws } = make();
    const w = ws.of(CHAT);
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:unstaged' });
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:staged' });
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:commit:abc1234' });
    w.closePaths('src');
    expect(w.tabs.map((t) => t.id)).toEqual([
      'chat',
      'diff:git:staged:app/src/a.ts',
      'diff:git:commit:abc1234:app/src/a.ts',
    ]);
    done();
  });

  it("names a git diff's file by its path in the chat's folder", async () => {
    const done = await inApp();
    const { ws } = make();
    const w = ws.of(CHAT);
    w.openGitDiff({ path: 'app/src/a.ts', source: 'git:staged' });
    w.openGitDiff({ path: 'lib/b.ts', source: 'git:staged' });
    w.open({ kind: 'file', path: 'src/a.ts' });
    const paths = w.tabs.flatMap((t) => (isPathTab(t) ? [w.chatPathOf(t)] : []));
    expect(paths).toEqual(['src/a.ts', null, 'src/a.ts']);
    done();
  });
});

describe('a git diff', () => {
  it('reads the unstaged diff and its hunks; Stage and Discard per hunk inside the chat folder', async () => {
    const { doc, statuses, stub } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    expect(stub.calls('git.diff')).toEqual([{ sessionId: 's1', path: 'app/src/a.ts' }]);
    expect(d.status).toBe('ready');
    expect(d.diff?.hunks).toHaveLength(2);
    expect(d.before).toBe(twenty);
    expect(d.after).toContain('line two\n');
    expect(d.actions).toEqual(['stage', 'discard']);
    expect(d.chatPath).toBe('src/a.ts');
  });

  it('asks for the staged diff, whose hunks unstage', async () => {
    const { doc, statuses, stub } = repo();
    stub.stageText('app/src/a.ts', twenty.replace('line 2\n', 'two\n'));
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:staged');
    await d.load();
    expect(stub.calls('git.diff').at(-1)).toEqual({
      sessionId: 's1',
      path: 'app/src/a.ts',
      staged: true,
    });
    expect(d.actions).toEqual(['unstage']);
  });

  it("a commit's diff is read-only and passes a rename's earlier path", async () => {
    const { doc, statuses, stub } = repo();
    const sha = stub.commitFiles({ 'app/src/a.ts': null, 'app/src/c.ts': twenty }, 'Move');
    await statuses.of(KEY).refresh();
    const d = doc('app/src/c.ts', `git:commit:${sha}`, 'app/src/a.ts');
    await d.load();
    expect(stub.calls('git.diff').at(-1)).toEqual({
      sessionId: 's1',
      path: 'app/src/c.ts',
      commit: sha,
      orig: 'app/src/a.ts',
    });
    expect(d.diff?.orig).toBe('app/src/a.ts');
    expect(d.actions).toEqual([]);
  });

  it('outside the chat folder: no hunk actions at all, and no path in the chat', async () => {
    const { doc, statuses, stub } = repo();
    stub.write('lib/b.ts', twenty.replace('line 5\n', 'five\n'));
    await statuses.of(KEY).refresh();
    const d = doc('lib/b.ts', 'git:unstaged');
    await d.load();
    expect(d.diff?.hunks).toHaveLength(1);
    expect(d.actions).toEqual([]);
    expect(d.chatPath).toBeNull();
  });

  it('acts on nothing before the status says where the chat folder is', async () => {
    const { doc } = repo();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    expect(d.actions).toEqual([]);
  });

  it('stages a hunk by its id, then shows the new diff and asks for status again', async () => {
    const { doc, statuses, stub } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    const first = d.diff!.hunks[0]!;
    const revision = d.revision;
    const asked = stub.calls('git.status').length;
    await d.act(0, 'stage');
    expect(stub.calls('git.applyHunk')).toEqual([
      { sessionId: 's1', path: 'app/src/a.ts', hunk: first.id, action: 'stage' },
    ]);
    expect(stub.index.get('app/src/a.ts')).toContain('line two\n');
    expect(stub.index.get('app/src/a.ts')).not.toContain('eighteen');
    expect(d.diff?.hunks).toHaveLength(1);
    expect(d.revision).toBeGreaterThan(revision);
    expect(stub.calls('git.status').length).toBeGreaterThan(asked);
    expect(d.notice).toBeNull();
  });

  it('discards a hunk only after the confirm says so', async () => {
    const { doc, statuses, stub, ask } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    ask.mockResolvedValueOnce(false);
    await d.act(1, 'discard');
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Discard this change to a.ts?',
        confirmLabel: 'Discard',
        destructive: true,
      }),
    );
    expect(stub.calls('git.applyHunk')).toEqual([]);
    await d.act(1, 'discard');
    expect(stub.worktree.get('app/src/a.ts')).toContain('line 18\n');
    expect(stub.worktree.get('app/src/a.ts')).toContain('line two\n');
  });

  it('Review Focus 1: Claude edits the file meanwhile, so the answer is STALE, nothing is applied and the tab refreshes', async () => {
    const { doc, statuses, stub } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    const indexBefore = stub.index.get('app/src/a.ts');
    // Claude rewrites the hunk the user is about to stage.
    stub.write(
      'app/src/a.ts',
      twenty.replace('line 2\n', 'line TWO by Claude\n').replace('line 18\n', 'eighteen\n'),
    );
    await d.act(0, 'stage');
    expect(stub.calls('git.applyHunk')).toHaveLength(1);
    expect(stub.index.get('app/src/a.ts')).toBe(indexBefore);
    expect(d.notice).toEqual({
      kind: 'stale',
      text: 'The file changed, so nothing was staged. These are its changes now.',
    });
    // The tab shows the file as it is now, with the new hunk's id.
    expect(d.after).toContain('line TWO by Claude\n');
    expect(d.diff?.hunks[0]?.lines).toContain('+line TWO by Claude');
    await d.act(0, 'stage');
    expect(stub.index.get('app/src/a.ts')).toContain('line TWO by Claude\n');
    expect(d.notice).toBeNull();
  });

  it("shows git's other refusals in the panel's words, and doesn't act twice at once", async () => {
    const { doc, statuses, stub } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    stub.locked = true;
    await d.act(0, 'stage');
    expect(d.notice?.kind).toBe('error');
    expect(d.notice?.text).toMatch(/index\.lock/);
    stub.locked = false;
    const release = stub.hold('git.applyHunk');
    const one = d.act(0, 'stage');
    await d.act(1, 'stage');
    release();
    await one;
    // The second click came while the first ran: only the locked try and the first were sent.
    const sent = stub.calls('git.applyHunk').map((c) => (c.hunk as { oldStart: number }).oldStart);
    expect(sent).toEqual([1, 1]);
  });

  it('refreshes quietly: the same diff again draws nothing new', async () => {
    const { doc, statuses } = repo();
    await statuses.of(KEY).refresh();
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    const revision = d.revision;
    await d.refresh();
    expect(d.revision).toBe(revision);
  });

  it("an error reading the diff says git's words; NOT_A_REPO in the panel's", async () => {
    const { doc, stub } = repo();
    stub.fail('git.diff', GIT_ERRORS.notARepo, 'fatal: not a git repository');
    const d = doc('app/src/a.ts', 'git:unstaged');
    await d.load();
    expect(d.status).toBe('error');
    expect(d.error).toEqual({ code: GIT_ERRORS.notARepo, message: 'fatal: not a git repository' });
  });
});
