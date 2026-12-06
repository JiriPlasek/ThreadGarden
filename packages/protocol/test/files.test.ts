import { describe, expect, it } from 'vitest';
import {
  FILE_TEXT_MAX,
  FILE_WATCH_MAX,
  FILES_CAPABILITY,
  FILES_BLAME_CAPABILITY,
  FILES_MANAGE_CAPABILITY,
  FILES_ERRORS,
  FILES_FORMAT_CAPABILITY,
  FILES_RESOLVE_CAPABILITY,
  FILES_DEFINITION_CAPABILITY,
  FILE_DEFINITION_MAX,
  FILE_RESOLVE_MAX,
  FileBaselineSchema,
  FileChangesSchema,
  FileContentSchema,
  PROTOCOL_VERSION,
  events,
  methods,
} from '../src/index.js';

describe('protocol 17: files in a chat', () => {
  it('is protocol 17 with the files capability', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect(FILES_CAPABILITY).toBe('files');
  });

  it('reads text with its line ending, an image, or a binary note', () => {
    const text = {
      kind: 'text',
      content: 'a\r\nb',
      version: 'v1',
      size: 4,
      eol: 'crlf',
      lossy: false,
    };
    expect(FileContentSchema.parse(text)).toEqual(text);
    expect(
      FileContentSchema.safeParse({
        kind: 'image',
        mime: 'image/png',
        base64: 'AA==',
        version: 'v',
        size: 1,
      }).success,
    ).toBe(true);
    expect(FileContentSchema.safeParse({ kind: 'binary', version: 'v', size: 9 }).success).toBe(
      true,
    );
    expect(FileContentSchema.safeParse({ ...text, eol: 'cr' }).success).toBe(false);
  });

  it('saves against a version, or null for a new file, up to the text limit', () => {
    const p = methods['files.write'].params;
    expect(p.safeParse({ sessionId: 's', path: 'a.ts', content: 'x', version: 'v' }).success).toBe(
      true,
    );
    expect(p.safeParse({ sessionId: 's', path: 'a.ts', content: 'x', version: null }).success).toBe(
      true,
    );
    expect(p.safeParse({ sessionId: 's', path: 'a.ts', content: 'x' }).success).toBe(false);
    expect(
      p.safeParse({
        sessionId: 's',
        path: 'a.ts',
        content: 'x'.repeat(FILE_TEXT_MAX + 1),
        version: 'v',
      }).success,
    ).toBe(false);
  });

  it('watches at most FILE_WATCH_MAX paths, and an empty set clears', () => {
    const p = methods['files.watch'].params;
    expect(p.safeParse({ sessionId: 's', paths: [] }).success).toBe(true);
    expect(
      p.safeParse({ sessionId: 's', paths: Array.from({ length: FILE_WATCH_MAX + 1 }, () => 'a') })
        .success,
    ).toBe(false);
  });

  it('lists edited files and, in a repo, what changed since the start', () => {
    const changes = {
      edited: [{ path: 'src/a.ts', change: 'modified', at: 1 }],
      sinceStart: { commit: 'abc', since: 1, files: [{ path: 'b.md', change: 'added', at: 2 }] },
    };
    expect(FileChangesSchema.parse(changes)).toEqual(changes);
    expect(FileChangesSchema.safeParse({ edited: [], sinceStart: null }).success).toBe(true);
  });

  it('has a baseline as text, absent, unknown or binary', () => {
    for (const b of [
      { kind: 'text', content: '', lossy: false },
      { kind: 'absent' },
      { kind: 'unknown' },
      { kind: 'binary' },
    ]) {
      expect(FileBaselineSchema.safeParse(b).success).toBe(true);
    }
    expect(
      methods['files.baseline'].params.safeParse({ sessionId: 's', path: 'a', source: 'git' })
        .success,
    ).toBe(false);
  });

  it('notices a change, with null for a deleted file', () => {
    expect(
      events['files.changed'].safeParse({ sessionId: 's', path: 'a', version: null }).success,
    ).toBe(true);
  });
});

describe('protocol 17: format a file', () => {
  it('formats content with the file line ending; null when no formatter applies', () => {
    const m = methods['files.format'];
    expect(
      m.params.safeParse({ sessionId: 's', path: 'a.ts', content: 'x', eol: 'crlf' }).success,
    ).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', content: 'x' }).success).toBe(false);
    expect(m.result.parse({ content: null, tools: [] })).toEqual({ content: null, tools: [] });
    expect(m.result.parse({ content: 'y', tools: ['prettier', 'eslint'] }).tools).toEqual([
      'prettier',
      'eslint',
    ]);
    // A later tool that failed: the earlier tools' text, and why the rest didn't run.
    expect(
      m.result.parse({ content: 'y', tools: ['prettier'], note: 'eslint took longer than 10 s' })
        .note,
    ).toBe('eslint took longer than 10 s');
  });

  it('has its capability and error code', () => {
    expect(FILES_FORMAT_CAPABILITY).toBe('files-format');
    expect(FILES_ERRORS.formatFailed).toBe('FORMAT_FAILED');
  });
});

describe('protocol 17: find a file by its path ending', () => {
  it('takes a path and answers the files that end with it', () => {
    const m = methods['files.resolve'];
    expect(m.params.safeParse({ sessionId: 's', path: 'components/X.tsx' }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's' }).success).toBe(false);
    expect(m.result.parse({ matches: ['a/components/X.tsx'] })).toEqual({
      matches: ['a/components/X.tsx'],
    });
    const many = Array.from({ length: FILE_RESOLVE_MAX + 1 }, (_, i) => `${i}/X.tsx`);
    expect(m.result.safeParse({ matches: many }).success).toBe(false);
    // More files than it answers: how many more.
    expect(m.result.parse({ matches: ['a/X.tsx'], more: 7 })).toEqual({
      matches: ['a/X.tsx'],
      more: 7,
    });
    expect(m.result.safeParse({ matches: [], more: -1 }).success).toBe(false);
    expect(m.result.safeParse({ matches: [], more: 1.5 }).success).toBe(false);
  });

  it('has its capability', () => {
    expect(FILES_RESOLVE_CAPABILITY).toBe('files-resolve');
    expect(FILE_RESOLVE_MAX).toBe(20);
  });
});

describe('protocol 17: go to definition', () => {
  it('takes a 1-based position and the unsaved text; answers targets and how they were found', () => {
    const m = methods['files.definition'];
    expect(
      m.params.safeParse({ sessionId: 's', path: 'a.ts', line: 3, column: 7, content: 'x' })
        .success,
    ).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', line: 3, column: 7 }).success).toBe(
      true,
    );
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', line: 0, column: 1 }).success).toBe(
      false,
    );
    const target = { path: 'src/b.ts', line: 2, column: 14, preview: 'export const b = 1;' };
    expect(m.result.parse({ targets: [target], via: 'typescript' })).toEqual({
      targets: [target],
      via: 'typescript',
    });
    expect(m.result.parse({ targets: [], via: 'typescript', outside: '@types/node' }).outside).toBe(
      '@types/node',
    );
    expect(m.result.safeParse({ targets: [], via: 'grep' }).success).toBe(false);
    const many = Array.from({ length: FILE_DEFINITION_MAX + 1 }, () => target);
    expect(m.result.safeParse({ targets: many, via: 'search' }).success).toBe(false);
  });

  it('has its capability', () => {
    expect(FILES_DEFINITION_CAPABILITY).toBe('files-definition');
    expect(FILE_DEFINITION_MAX).toBe(20);
  });
});

describe('protocol 17: blame a file', () => {
  it("answers each line's commit, with the commits' details once each", () => {
    const m = methods['files.blame'];
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts' }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's' }).success).toBe(false);
    const commit = {
      author: 'Ana Wobble',
      authorMail: 'ana@example.com',
      time: 1_700_000_000_000,
      summary: 'Add greet',
      message: 'Add greet\n\nWith a test.',
    };
    const r = m.result.parse({
      version: 'v1',
      lines: [{ commit: 'c1' }, { commit: null }],
      commits: { c1: commit },
    });
    expect(r.lines[1]!.commit).toBeNull();
    expect(m.result.safeParse({ lines: [], commits: {} }).success).toBe(false);
    expect(r.commits.c1).toEqual(commit);
  });

  it('says why a file has no blame', () => {
    const m = methods['files.blame'];
    for (const noBlame of ['not-repo', 'untracked', 'binary', 'too-large'] as const) {
      expect(m.result.parse({ version: 'v1', lines: [], commits: {}, noBlame }).noBlame).toBe(
        noBlame,
      );
    }
    expect(
      m.result.safeParse({ version: 'v1', lines: [], commits: {}, noBlame: 'nope' }).success,
    ).toBe(false);
  });

  it('has its capability and error code', () => {
    expect(FILES_BLAME_CAPABILITY).toBe('files-blame');
    expect(FILES_ERRORS.blameFailed).toBe('BLAME_FAILED');
  });
});

describe('protocol 17: rename, delete and new folders (files-manage)', () => {
  it('renames from one path to another', () => {
    const m = methods['files.rename'];
    expect(m.params.safeParse({ sessionId: 's', from: 'a.ts', to: 'src/b.ts' }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', from: 'a.ts' }).success).toBe(false);
    expect(m.result.parse({})).toEqual({});
  });

  it('deletes, or only says where it would go with dryRun', () => {
    const m = methods['files.delete'];
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts' }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', dryRun: true }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', dryRun: 'yes' }).success).toBe(false);
    // What the confirm promised: the bin, or for good.
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', trash: true }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', trash: false }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's', path: 'a.ts', trash: 'bin' }).success).toBe(false);
    expect(m.result.parse({ trashed: true })).toEqual({ trashed: true });
    expect(m.result.safeParse({}).success).toBe(false);
  });

  it('makes a folder', () => {
    const m = methods['files.mkdir'];
    expect(m.params.safeParse({ sessionId: 's', path: 'a/b' }).success).toBe(true);
    expect(m.params.safeParse({ sessionId: 's' }).success).toBe(false);
    expect(m.result.parse({})).toEqual({});
  });

  it('has its capability and error codes', () => {
    expect(FILES_MANAGE_CAPABILITY).toBe('files-manage');
    expect(FILES_ERRORS.exists).toBe('EXISTS');
    expect(FILES_ERRORS.trashFailed).toBe('TRASH_FAILED');
  });
});
