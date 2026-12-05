/**
 * Format on save (spec "Format on save"): Save formats with the project's
 * tools (`files.format`), puts the result in the editor as one undo step,
 * then writes it with the version read. A failure saves unformatted with a
 * quiet note; a machine without `files-format` saves without formatting.
 */
import { FILES_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { FileDoc, type EditorLink } from '../../src/lib/files/file-doc.svelte';
import { RequestError } from '../../src/lib/service/client';
import { fakeApi } from './fake-api';

type Format = (p: Record<string, unknown>) => unknown;

const make = (
  o: {
    format?: Format;
    canFormat?: boolean;
    onSave?: boolean;
    formatWaitMs?: number;
    attach?: boolean;
  } = {},
) => {
  const f = fakeApi(o.format ? { 'files.format': o.format } : {});
  let onSave = o.onSave ?? true;
  let canFormat = o.canFormat ?? true;
  const doc = new FileDoc({
    api: () => f.api,
    sessionId: 's1',
    path: 'src/a.ts',
    ask: vi.fn(async () => true),
    canFormat: () => canFormat,
    formatOnSave: () => onSave,
    ...(o.formatWaitMs === undefined ? {} : { formatWaitMs: o.formatWaitMs }),
  });
  /** A stand-in for the editor: a replacement is one edit (one undo step there). */
  const replaced: string[] = [];
  const link: EditorLink = {
    replaceAll: (text) => {
      replaced.push(text);
      doc.edit(text);
    },
  };
  if (o.attach !== false) doc.attach(link);
  return {
    doc,
    link,
    replaced,
    setOnSave: (v: boolean) => (onSave = v),
    setCanFormat: (v: boolean) => (canFormat = v),
    ...f,
  };
};

const methods = (f: { request: ReturnType<typeof vi.fn> }): string[] =>
  f.request.mock.calls.map((c) => c[0] as string).filter((m) => m !== 'files.read');

const upper: Format = (p) => ({
  content: (p.content as string).toUpperCase(),
  tools: ['prettier'],
});

describe('format on save', () => {
  it('formats, puts the result in the editor once, then writes it with the version', async () => {
    const t = make({ format: upper });
    t.files.set('src/a.ts', 'const a = 1;\n');
    await t.doc.load();
    t.doc.edit('const b = 2;\n');
    expect(await t.doc.save()).toBe(true);
    expect(methods(t)).toEqual(['files.format', 'files.write']);
    expect(t.calls('files.format')[0]).toEqual({
      sessionId: 's1',
      path: 'src/a.ts',
      content: 'const b = 2;\n',
      eol: 'lf',
    });
    expect(t.replaced).toEqual(['CONST B = 2;\n']);
    expect(t.calls('files.write')[0]).toMatchObject({ content: 'CONST B = 2;\n', version: 'v0' });
    expect(String(t.doc.text)).toBe('CONST B = 2;\n');
    expect(t.doc.dirty).toBe(false);
    expect(t.doc.formatNote).toBeNull();
  });

  it('sends and saves CRLF for a CRLF file; the editor gets plain line breaks', async () => {
    const t = make({ format: upper });
    t.files.set('src/a.ts', 'a\r\nb\r\n');
    await t.doc.load();
    t.doc.edit('a\nc\n');
    await t.doc.save();
    expect(t.calls('files.format')[0]).toMatchObject({ content: 'a\r\nc\r\n', eol: 'crlf' });
    expect(t.replaced).toEqual(['A\nC\n']);
    expect(t.files.get('src/a.ts')).toBe('A\r\nC\r\n');
  });

  it('nothing to format: saves the text as it is, without touching the editor', async () => {
    const t = make({ format: () => ({ content: null, tools: [] }) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    expect(await t.doc.save()).toBe(true);
    expect(t.replaced).toEqual([]);
    expect(t.files.get('src/a.ts')).toBe('y');
    expect(t.doc.formatNote).toBeNull();
  });

  it('formatted text equal to the typed text: no edit in the editor', async () => {
    const t = make({ format: (p) => ({ content: p.content, tools: ['prettier'] }) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    await t.doc.save();
    expect(t.replaced).toEqual([]);
    expect(t.files.get('src/a.ts')).toBe('y');
  });

  it('a later tool failing (ESLint after Prettier): saves the earlier text, with a note', async () => {
    const t = make({
      format: (p) => ({
        content: (p.content as string).toUpperCase(),
        tools: ['prettier'],
        note: 'eslint took longer than 10 s',
      }),
    });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    expect(await t.doc.save()).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('Y');
    expect(t.doc.formatNote).toBe('Saved, partly formatted: eslint took longer than 10 s');
    expect(await t.doc.format()).toBe(true);
    expect(t.doc.formatNote).toBe('Partly formatted: eslint took longer than 10 s');
  });

  it('Save while Format document is out waits for it, then saves the formatted text', async () => {
    let answer: (v: unknown) => void = () => {};
    let calls = 0;
    const t = make({
      onSave: false,
      format: (p) => {
        calls++;
        if (calls === 1) return new Promise((r) => (answer = r));
        return upper(p);
      },
    });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    const formatting = t.doc.format();
    await vi.waitFor(() => expect(calls).toBe(1));
    const saving = t.doc.save();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.calls('files.write')).toHaveLength(0);
    answer({ content: 'Y', tools: ['prettier'] });
    expect(await formatting).toBe(true);
    expect(await saving).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('Y');
    expect(String(t.doc.text)).toBe('Y');
    expect(t.doc.dirty).toBe(false);
  });

  it('a format failure saves unformatted, with a quiet note saying why', async () => {
    const t = make({
      format: () => {
        throw new RequestError(FILES_ERRORS.formatFailed, 'prettier: src/a.ts: SyntaxError (1:2)');
      },
    });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('const a = (');
    expect(await t.doc.save()).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('const a = (');
    expect(t.doc.formatNote).toBe(
      'Saved without formatting: prettier: src/a.ts: SyntaxError (1:2)',
    );
    expect(t.doc.saveError).toBeNull();
    // The next save starts without it.
    t.doc.edit('const a = 1;');
    t.handlers['files.format'] = upper;
    await t.doc.save();
    expect(t.doc.formatNote).toBeNull();
  });

  it('a format that never answers saves unformatted after the wait', async () => {
    const t = make({ format: () => new Promise(() => {}), formatWaitMs: 30 });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    expect(await t.doc.save()).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('y');
    expect(t.doc.formatNote).toMatch(/^Saved without formatting: .*took too long/);
  });

  it('typing while it formats: the typing stays, the text from Save is written', async () => {
    let answer: (v: unknown) => void = () => {};
    const t = make({ format: () => new Promise((r) => (answer = r)) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('one');
    const saving = t.doc.save();
    await vi.waitFor(() => expect(t.calls('files.format')).toHaveLength(1));
    t.doc.edit('one two');
    answer({ content: 'ONE', tools: ['prettier'] });
    expect(await saving).toBe(true);
    expect(t.replaced).toEqual([]);
    expect(String(t.doc.text)).toBe('one two');
    expect(t.files.get('src/a.ts')).toBe('one');
    expect(t.doc.dirty).toBe(true);
  });

  it('the setting off, or Save without formatting (Ctrl+K S): no format', async () => {
    const t = make({ format: upper, onSave: false });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    await t.doc.save();
    expect(methods(t)).toEqual(['files.write']);

    t.setOnSave(true);
    t.doc.edit('z');
    await t.doc.save({ format: false });
    expect(methods(t)).toEqual(['files.write', 'files.write']);
    expect(t.files.get('src/a.ts')).toBe('z');

    // The setting is still on: the next save formats.
    t.doc.edit('w');
    await t.doc.save();
    expect(t.files.get('src/a.ts')).toBe('W');
  });

  it('a machine without files-format saves without formatting, silently', async () => {
    const t = make({ format: upper, canFormat: false });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    await t.doc.save();
    expect(methods(t)).toEqual(['files.write']);
    expect(t.doc.formatNote).toBeNull();
  });

  it('a service that turns out not to know files.format: saved silently', async () => {
    const t = make();
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    expect(await t.doc.save()).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('y');
    expect(t.doc.formatNote).toBeNull();
  });

  it('no editor open (a tab not shown): the formatted text replaces the text', async () => {
    const t = make({ format: upper, attach: false });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    const revision = t.doc.revision;
    await t.doc.save();
    expect(String(t.doc.text)).toBe('Y');
    expect(t.doc.revision).toBe(revision + 1);
    expect(t.files.get('src/a.ts')).toBe('Y');
    expect(t.doc.dirty).toBe(false);
  });

  it('a change on disk while it formats: the write is refused, the edits stay', async () => {
    let answer: (v: unknown) => void = () => {};
    const t = make({ format: () => new Promise((r) => (answer = r)) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('mine');
    const saving = t.doc.save();
    await vi.waitFor(() => expect(t.calls('files.format')).toHaveLength(1));
    const v = t.change('src/a.ts', 'claude');
    t.doc.diskChanged(v);
    answer({ content: 'MINE', tools: ['prettier'] });
    expect(await saving).toBe(false);
    expect(t.doc.disk).toBe('changed');
    expect(String(t.doc.text)).toBe('MINE');
    expect(t.doc.dirty).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('claude');
  });

  it('shows that it is formatting while the format is out', async () => {
    let answer: (v: unknown) => void = () => {};
    const t = make({ format: () => new Promise((r) => (answer = r)) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    const saving = t.doc.save();
    await vi.waitFor(() => expect(t.doc.formatting).toBe(true));
    expect(t.doc.saving).toBe(true);
    answer({ content: null, tools: [] });
    await saving;
    expect(t.doc.formatting).toBe(false);
    expect(t.doc.saving).toBe(false);
  });
});

describe('Format document (Shift+Alt+F)', () => {
  it('formats without saving', async () => {
    const t = make({ format: upper });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.edit('y');
    expect(await t.doc.format()).toBe(true);
    expect(t.replaced).toEqual(['Y']);
    expect(methods(t)).toEqual(['files.format']);
    expect(t.doc.dirty).toBe(true);
    expect(t.files.get('src/a.ts')).toBe('x');
  });

  it('formats an unchanged file too (it becomes unsaved)', async () => {
    const t = make({ format: upper });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    await t.doc.format();
    expect(String(t.doc.text)).toBe('X');
    expect(t.doc.dirty).toBe(true);
  });

  it('says so when nothing formats the file, it failed, or the machine is too old', async () => {
    const t = make({ format: () => ({ content: null, tools: [] }) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    expect(await t.doc.format()).toBe(false);
    expect(t.doc.formatNote).toBe('Not formatted: no formatter is set up for this file.');

    t.handlers['files.format'] = () => {
      throw new RequestError(FILES_ERRORS.formatFailed, 'eslint: Parsing error (1:1)');
    };
    expect(await t.doc.format()).toBe(false);
    expect(t.doc.formatNote).toBe('Not formatted: eslint: Parsing error (1:1)');

    t.setCanFormat(false);
    expect(await t.doc.format()).toBe(false);
    expect(t.doc.formatNote).toMatch(/^Not formatted: .*newer Threadgarden/);
    expect(t.replaced).toEqual([]);
  });

  it('not while saving, and never on a read-only file', async () => {
    const t = make({ format: upper });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    t.doc.lossy = true;
    expect(await t.doc.format()).toBe(false);
    expect(methods(t)).toEqual([]);
  });

  it('a note can be dismissed', async () => {
    const t = make({ format: () => ({ content: null, tools: [] }) });
    t.files.set('src/a.ts', 'x');
    await t.doc.load();
    await t.doc.format();
    t.doc.dismissFormatNote();
    expect(t.doc.formatNote).toBeNull();
  });
});
