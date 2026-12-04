import { FILES_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { FileDoc } from '../../src/lib/files/file-doc.svelte';
import { RequestError } from '../../src/lib/service/client';
import { fakeApi } from './fake-api';

const make = (o: { answer?: boolean; handlers?: Parameters<typeof fakeApi>[0] } = {}) => {
  const f = fakeApi(o.handlers);
  const ask = vi.fn(async () => o.answer ?? true);
  const doc = new FileDoc({ api: () => f.api, sessionId: 's1', path: 'src/a.ts', ask });
  return { doc, ask, ...f };
};

describe('a file tab: loading', () => {
  it('reads the file: text, version, line ending, not dirty', async () => {
    const { doc, files } = make();
    files.set('src/a.ts', 'export const a = 1;\n');
    await doc.load();
    expect(doc.status).toBe('ready');
    expect(doc.kind).toBe('text');
    expect(String(doc.text)).toBe('export const a = 1;\n');
    expect(doc.version).toBe('v0');
    expect(doc.eol).toBe('lf');
    expect(doc.dirty).toBe(false);
  });

  it('shows a CRLF file with plain line breaks and remembers its ending', async () => {
    const { doc, files } = make();
    files.set('src/a.ts', 'one\r\ntwo\r\n');
    await doc.load();
    expect(String(doc.text)).toBe('one\ntwo\n');
    expect(doc.eol).toBe('crlf');
  });

  it('a file that is not valid UTF-8 opens read-only', async () => {
    const { doc } = make({
      handlers: {
        'files.read': () => ({
          kind: 'text',
          content: 'caf�',
          version: 'v1',
          size: 4,
          eol: 'lf',
          lossy: true,
        }),
      },
    });
    await doc.load();
    expect(doc.readOnly).toBe(true);
    doc.edit('cafe');
    expect(await doc.save()).toBe(false);
  });

  it('images and binary files are not text', async () => {
    const image = make({
      handlers: {
        'files.read': () => ({
          kind: 'image',
          mime: 'image/png',
          base64: 'AAA',
          version: 'v',
          size: 3,
        }),
      },
    });
    await image.doc.load();
    expect(image.doc.kind).toBe('image');
    expect(image.doc.image).toEqual({ mime: 'image/png', base64: 'AAA' });
    expect(image.doc.readOnly).toBe(true);
    const binary = make({
      handlers: { 'files.read': () => ({ kind: 'binary', version: 'v', size: 9 }) },
    });
    await binary.doc.load();
    expect(binary.doc.kind).toBe('binary');
    expect(binary.doc.size).toBe(9);
  });

  it('a refused read is kept with its code (too large, not found)', async () => {
    const { doc } = make({
      handlers: {
        'files.read': () => {
          throw new RequestError(FILES_ERRORS.tooLarge, 'Too large');
        },
      },
    });
    await doc.load();
    expect(doc.status).toBe('error');
    expect(doc.error?.code).toBe(FILES_ERRORS.tooLarge);
  });
});

describe('a file tab: saving', () => {
  it('sends the text in the line ending the file had, with the version it was read at', async () => {
    const { doc, files, calls } = make();
    files.set('src/a.ts', 'one\r\ntwo\r\n');
    await doc.load();
    doc.edit('one\nTWO\n');
    expect(doc.dirty).toBe(true);
    expect(await doc.save()).toBe(true);
    expect(calls('files.write').at(-1)).toEqual({
      sessionId: 's1',
      path: 'src/a.ts',
      content: 'one\r\nTWO\r\n',
      version: 'v0',
    });
    expect(files.get('src/a.ts')).toBe('one\r\nTWO\r\n');
    expect(doc.dirty).toBe(false);
    expect(doc.version).toBe('v1');
  });

  it('an edit undone is not dirty', async () => {
    const { doc, files } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('one!\n');
    doc.edit('one\n');
    expect(doc.dirty).toBe(false);
  });

  it('never saves over a newer file: CHANGED_ON_DISK shows the bar, the file stays', async () => {
    const { doc, files, change } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    change('src/a.ts', 'claude\n');
    expect(await doc.save()).toBe(false);
    expect(files.get('src/a.ts')).toBe('claude\n');
    expect(doc.disk).toBe('changed');
    expect(doc.dirty).toBe(true);
    expect(String(doc.text)).toBe('mine\n');
  });

  it('Reload drops my edits for the file on disk', async () => {
    const { doc, files, change } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    change('src/a.ts', 'claude\n');
    await doc.save();
    await doc.reload();
    expect(String(doc.text)).toBe('claude\n');
    expect(doc.dirty).toBe(false);
    expect(doc.disk).toBe('same');
  });

  it('Keep mine: the next Save asks, then overwrites that version', async () => {
    const { doc, files, change, ask } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    change('src/a.ts', 'claude\n');
    await doc.save();
    await doc.keepMine();
    expect(doc.disk).toBe('same');
    expect(await doc.save()).toBe(true);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Overwrite' }));
    expect(files.get('src/a.ts')).toBe('mine\n');
  });

  it('Keep mine, then the file changes again: refused again, never silent', async () => {
    const { doc, files, change } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    change('src/a.ts', 'claude\n');
    await doc.save();
    await doc.keepMine();
    change('src/a.ts', 'claude again\n');
    expect(await doc.save()).toBe(false);
    expect(files.get('src/a.ts')).toBe('claude again\n');
    expect(doc.disk).toBe('changed');
  });

  it('Keep mine, then cancelling the question writes nothing', async () => {
    const { doc, files, change, ask } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    change('src/a.ts', 'claude\n');
    await doc.save();
    await doc.keepMine();
    ask.mockResolvedValueOnce(false);
    expect(await doc.save()).toBe(false);
    expect(files.get('src/a.ts')).toBe('claude\n');
  });

  it('Revert drops the edits', async () => {
    const { doc, files } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    const revision = doc.revision;
    doc.edit('two\n');
    doc.revert();
    expect(String(doc.text)).toBe('one\n');
    expect(doc.dirty).toBe(false);
    expect(doc.revision).toBeGreaterThan(revision);
  });
});

describe('a file tab: changes on disk', () => {
  it('reloads silently when there are no edits', async () => {
    const { doc, files, change } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    const version = change('src/a.ts', 'two\n');
    doc.diskChanged(version);
    await vi.waitFor(() => expect(String(doc.text)).toBe('two\n'));
    expect(doc.disk).toBe('same');
  });

  it('with edits, shows the bar and keeps them', async () => {
    const { doc, files, change } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('mine\n');
    doc.diskChanged(change('src/a.ts', 'two\n'));
    expect(doc.disk).toBe('changed');
    expect(String(doc.text)).toBe('mine\n');
  });

  it('its own save is not a change on disk, even when the notice comes first', async () => {
    let release: () => void = () => {};
    const f = fakeApi();
    const write = f.handlers['files.write']!;
    f.handlers['files.write'] = async (p) => {
      const r = write(p);
      // The service tells of the new version before it answers the write.
      f.emit('files.changed', {
        sessionId: 's1',
        path: 'src/a.ts',
        version: f.versionOf('src/a.ts'),
      });
      await new Promise<void>((resolve) => (release = resolve));
      return r;
    };
    const doc = new FileDoc({
      api: () => f.api,
      sessionId: 's1',
      path: 'src/a.ts',
      ask: async () => true,
    });
    f.api.on('files.changed', (e) => doc.diskChanged((e as { version: string }).version));
    f.files.set('src/a.ts', 'one\n');
    await doc.load();
    doc.edit('two\n');
    const saving = doc.save();
    await vi.waitFor(() => expect(doc.saving).toBe(true));
    await new Promise((r) => setTimeout(r, 5));
    release();
    expect(await saving).toBe(true);
    expect(doc.disk).toBe('same');
    expect(doc.dirty).toBe(false);
  });

  /** Holds each `files.read` until `release()`: a reload in flight. */
  const slowReads = (f: ReturnType<typeof make>) => {
    const read = f.handlers['files.read']!;
    const waiting: Array<() => void> = [];
    f.handlers['files.read'] = async (p) => {
      const r = read(p); // what is on disk when the read starts
      await new Promise<void>((resolve) => waiting.push(resolve));
      return r;
    };
    return {
      release: async () => {
        waiting.splice(0).forEach((r) => r());
        await new Promise((r) => setTimeout(r, 5));
      },
      started: () => waiting.length,
    };
  };

  it('typing while a quiet reload is out keeps the typing, and shows the bar', async () => {
    const f = make();
    const { doc, files, change } = f;
    files.set('src/a.ts', 'one\n');
    await doc.load();
    const slow = slowReads(f);
    doc.diskChanged(change('src/a.ts', 'two\n'));
    await vi.waitFor(() => expect(slow.started()).toBe(1));
    doc.edit('one, mine\n');
    await slow.release();
    expect(String(doc.text)).toBe('one, mine\n');
    expect(doc.dirty).toBe(true);
    expect(doc.disk).toBe('changed');
    // Save is refused (the edits apply to the old version), never silent.
    expect(await doc.save()).toBe(false);
    expect(files.get('src/a.ts')).toBe('two\n');
  });

  it('Reload while a quiet reload is out still drops my edits', async () => {
    const f = make();
    const { doc, files, change } = f;
    files.set('src/a.ts', 'one\n');
    await doc.load();
    const slow = slowReads(f);
    doc.diskChanged(change('src/a.ts', 'two\n'));
    await vi.waitFor(() => expect(slow.started()).toBe(1));
    doc.edit('one, mine\n');
    const reloading = doc.reload();
    await slow.release();
    await reloading;
    expect(String(doc.text)).toBe('two\n');
    expect(doc.dirty).toBe(false);
    expect(doc.disk).toBe('same');
  });

  it('a second change while a reload is out is read too', async () => {
    const f = make();
    const { doc, files, change } = f;
    files.set('src/a.ts', 'one\n');
    await doc.load();
    const slow = slowReads(f);
    doc.diskChanged(change('src/a.ts', 'two\n'));
    await vi.waitFor(() => expect(slow.started()).toBe(1));
    doc.diskChanged(change('src/a.ts', 'three\n'));
    await slow.release();
    await vi.waitFor(() => expect(slow.started()).toBe(1));
    await slow.release();
    expect(String(doc.text)).toBe('three\n');
    expect(doc.version).toBe(f.versionOf('src/a.ts'));
    expect(doc.disk).toBe('same');
  });

  it('deleted on disk: Save puts it back after a question', async () => {
    const { doc, files, change, ask, calls } = make();
    files.set('src/a.ts', 'one\n');
    await doc.load();
    change('src/a.ts', null);
    doc.diskChanged(null);
    expect(doc.disk).toBe('deleted');
    expect(await doc.save()).toBe(true);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Save a.ts again?' }));
    expect(calls('files.write').at(-1)?.version).toBeNull();
    expect(files.get('src/a.ts')).toBe('one\n');
  });
});
