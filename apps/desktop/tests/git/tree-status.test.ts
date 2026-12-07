import type { GitEntry, GitStatus } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import {
  TONE_CLASS,
  foldersWithChanges,
  markTitle,
  markerOf,
  statusByPath,
} from '../../src/lib/git/tree-status';
import { GitStub, everyState, withRareStates } from './stub';

const entry = (
  path: string,
  index: GitEntry['index'],
  worktree: GitEntry['worktree'],
  more: Partial<GitEntry> = {},
): GitEntry => ({ path, index, worktree, conflicted: false, ...more });

const statusOf = (entries: GitEntry[], chatPrefix = ''): GitStatus => ({
  ...new GitStub({ files: { 'x.ts': 'x\n' } }).status(),
  chatPrefix,
  entries,
});

describe('markerOf', () => {
  it('maps every kind of change to a letter and a tone', () => {
    expect(markerOf(entry('a', 'unmodified', 'modified'))).toMatchObject({
      letter: 'M',
      tone: 'modified',
      conflicted: false,
    });
    expect(markerOf(entry('a', 'modified', 'unmodified'))).toMatchObject({ letter: 'M' });
    expect(markerOf(entry('a', 'untracked', 'untracked'))).toMatchObject({
      letter: 'U',
      tone: 'untracked',
    });
    expect(markerOf(entry('a', 'added', 'unmodified'))).toMatchObject({
      letter: 'A',
      tone: 'added',
    });
    expect(markerOf(entry('a', 'unmodified', 'deleted'))).toMatchObject({
      letter: 'D',
      tone: 'deleted',
    });
    expect(markerOf(entry('a', 'deleted', 'unmodified'))).toMatchObject({ letter: 'D' });
    expect(markerOf(entry('a', 'renamed', 'unmodified', { orig: 'b' }))).toMatchObject({
      letter: 'R',
      tone: 'renamed',
    });
  });

  it('marks a conflict whatever its sides say', () => {
    for (const [index, worktree] of [
      ['modified', 'modified'],
      ['added', 'added'],
      ['deleted', 'modified'],
      ['modified', 'deleted'],
    ] as const) {
      expect(markerOf(entry('a', index, worktree, { conflicted: true }))).toMatchObject({
        tone: 'conflict',
        conflicted: true,
        label: 'Conflict',
      });
    }
  });

  it('shows M for a file staged and then changed again', () => {
    expect(markerOf(entry('a', 'modified', 'modified'))).toMatchObject({ letter: 'M' });
  });

  it('keeps A and R when the file changed again on disk, and D once it is gone from disk', () => {
    expect(markerOf(entry('a', 'added', 'modified')).letter).toBe('A');
    expect(markerOf(entry('a', 'renamed', 'modified', { orig: 'b' })).letter).toBe('R');
    expect(markerOf(entry('a', 'added', 'deleted')).letter).toBe('D');
  });

  it('shows a file deleted in the index but back on disk as untracked', () => {
    expect(markerOf(entry('a', 'deleted', 'untracked')).letter).toBe('U');
  });

  it('shows copies as added and a type change as modified', () => {
    expect(markerOf(entry('a', 'copied', 'unmodified', { orig: 'b' })).letter).toBe('A');
    expect(markerOf(entry('a', 'typechange', 'unmodified')).letter).toBe('M');
  });

  it('dims an ignored file, with no letter', () => {
    expect(markerOf(entry('a', 'ignored', 'ignored'))).toEqual({
      letter: '',
      tone: 'ignored',
      label: 'Ignored',
      conflicted: false,
      dim: true,
    });
  });

  it('has a theme tone for every tone', () => {
    for (const tone of [
      'modified',
      'added',
      'untracked',
      'deleted',
      'renamed',
      'conflict',
      'ignored',
    ] as const) {
      expect(TONE_CLASS[tone]).toMatch(/text-/);
    }
  });
});

describe('statusByPath', () => {
  it('keys each file in the chat folder by its path there, and leaves out the rest', () => {
    const stub = everyState();
    const byPath = statusByPath(withRareStates(stub.status()));
    expect([...byPath.keys()].sort()).toEqual(
      [
        'added.ts',
        'back.ts',
        'both-added.ts',
        'both.ts',
        'conflict.ts',
        'copy.ts',
        'deleted.ts',
        'dist/out.js',
        'gone.ts',
        'link',
        'modified.ts',
        'new-name.ts',
        'run.sh',
        'staged.ts',
        'untracked.ts',
      ].sort(),
    );
    // packages/b's staged files, and README.md at the top, are outside the chat's folder.
    expect(byPath.has('one.ts')).toBe(false);
    expect([...byPath.keys()].some((k) => k.startsWith('packages/'))).toBe(false);

    expect(byPath.get('modified.ts')?.letter).toBe('M');
    expect(byPath.get('staged.ts')?.letter).toBe('M');
    expect(byPath.get('both.ts')?.letter).toBe('M');
    expect(byPath.get('added.ts')?.letter).toBe('A');
    expect(byPath.get('deleted.ts')?.letter).toBe('D');
    expect(byPath.get('new-name.ts')?.letter).toBe('R');
    expect(byPath.get('untracked.ts')?.letter).toBe('U');
    expect(byPath.get('run.sh')?.letter).toBe('M');
    expect(byPath.get('conflict.ts')?.conflicted).toBe(true);
    expect(byPath.get('both-added.ts')?.conflicted).toBe(true);
    expect(byPath.get('gone.ts')?.conflicted).toBe(true);
    expect(byPath.get('dist/out.js')?.dim).toBe(true);
  });

  it('keeps everything with the chat at the top of the repository', () => {
    const byPath = statusByPath(
      statusOf([entry('a.ts', 'modified', 'unmodified'), entry('src/b.ts', 'added', 'unmodified')]),
    );
    expect([...byPath.keys()]).toEqual(['a.ts', 'src/b.ts']);
  });

  it('leaves out an entry for the chat folder itself and a sibling folder sharing its prefix', () => {
    const byPath = statusByPath(
      statusOf(
        [
          entry('packages/a', 'modified', 'unmodified'),
          entry('packages/ab/x.ts', 'modified', 'unmodified'),
          entry('packages/a/x.ts', 'modified', 'unmodified'),
        ],
        'packages/a',
      ),
    );
    expect([...byPath.keys()]).toEqual(['x.ts']);
  });

  it("a rename says where it came from: in the chat folder by its path there, else the repository's", () => {
    const byPath = statusByPath(
      statusOf(
        [
          entry('app/b.ts', 'renamed', 'unmodified', { orig: 'app/a.ts' }),
          entry('app/c.ts', 'renamed', 'unmodified', { orig: 'lib/c.ts' }),
          entry('app/d.ts', 'modified', 'unmodified'),
        ],
        'app',
      ),
    );
    expect(byPath.get('b.ts')?.orig).toBe('a.ts');
    expect(markTitle(byPath.get('b.ts')!)).toBe('Renamed from a.ts');
    expect(markTitle(byPath.get('c.ts')!)).toBe('Renamed from lib/c.ts');
    expect(byPath.get('d.ts')?.orig).toBeUndefined();
    expect(markTitle(byPath.get('d.ts')!)).toBe(byPath.get('d.ts')!.label);
  });

  it('is empty without a status', () => {
    expect(statusByPath(null).size).toBe(0);
    expect(foldersWithChanges(null).size).toBe(0);
  });
});

describe('foldersWithChanges', () => {
  it('marks every folder above a change, in the chat folder only', () => {
    const folders = foldersWithChanges(
      statusOf(
        [
          entry('app/src/lib/deep/a.ts', 'unmodified', 'modified'),
          entry('app/docs/b.md', 'untracked', 'untracked'),
          entry('app/top.ts', 'modified', 'unmodified'),
          entry('other/c.ts', 'modified', 'unmodified'),
        ],
        'app',
      ),
    );
    expect([...folders].sort()).toEqual(['docs', 'src', 'src/lib', 'src/lib/deep']);
  });

  it('counts conflicts but not ignored files', () => {
    const folders = foldersWithChanges(
      statusOf([
        entry('merge/x.ts', 'modified', 'modified', { conflicted: true }),
        entry('dist/out.js', 'ignored', 'ignored'),
      ]),
    );
    expect([...folders]).toEqual(['merge']);
  });
});
