import { Terminal, type ILink } from '@xterm/xterm';
import { describe, expect, it, vi } from 'vitest';
import { refLabel } from '../../src/lib/files/links';
import {
  findTerminalLinks,
  folderIn,
  linkOf,
  linkProvider,
  rangeText,
  showsAddress,
  type LinkSettings,
  type TerminalLink,
} from '../../src/lib/terminal/links';

const CWD = '/home/u/proj';
const WIN = 'C:\\Users\\me\\proj';
const HERE: LinkSettings = { localhost: true, files: { cwd: CWD, base: '' }, hardWraps: false };

/** Each link found: the text it covers, and what it opens. */
const found = (text: string, s: LinkSettings = HERE): [string, string][] =>
  findTerminalLinks(text, s).map(({ start, end, link }) => [
    text.slice(start, end),
    link.kind === 'url' ? link.url : `file ${refLabel(link.ref)}`,
  ]);

describe('web addresses in output', () => {
  it.each([
    ['  ➜  Local:   http://127.0.0.1:4200/', 'http://127.0.0.1:4200/'],
    ['Changelog: https://pnpm.io/v/12.29.0', 'https://pnpm.io/v/12.29.0'],
    ['See https://nx.dev/recipes/vite.', 'https://nx.dev/recipes/vite'],
    ['(docs: https://example.com/a)', 'https://example.com/a'],
    ['https://en.wikipedia.org/wiki/Foo_(bar), then', 'https://en.wikipedia.org/wiki/Foo_(bar)'],
    ["'https://example.com/q?a=1&b=2#top'", 'https://example.com/q?a=1&b=2#top'],
    ['<https://example.com/x>', 'https://example.com/x'],
    ['│ https://example.com/box │', 'https://example.com/box'],
  ])('links %j', (text, link) => {
    expect(found(text)).toEqual([[link, link]]);
  });

  it('opens an any-address server on localhost', () => {
    expect(found('Listening on http://0.0.0.0:3000')).toEqual([
      ['http://0.0.0.0:3000', 'http://localhost:3000/'],
    ]);
  });

  it("links localhost only where it is this device's", () => {
    const away: LinkSettings = { ...HERE, localhost: false };
    expect(found('http://localhost:5173/ and http://127.0.0.1:1/', away)).toEqual([]);
    expect(found('http://192.168.1.5:5173/', away)).toEqual([
      ['http://192.168.1.5:5173/', 'http://192.168.1.5:5173/'],
    ]);
  });

  it.each([
    ['with a trailing dot', 'http://localhost.:3000/'],
    ['a subdomain with a trailing dot', 'http://app.localhost.:3000/'],
    ['IPv4 written as IPv6', 'http://[::ffff:127.0.0.1]:3000/'],
    ['another 127/8 address written as IPv6', 'http://[::ffff:127.1.2.3]:3000/'],
    ['the any-address written as IPv6', 'http://[::ffff:0.0.0.0]:3000/'],
    ['IPv6 loopback written out', 'http://[0:0:0:0:0:0:0:1]:3000/'],
  ])('knows localhost %s', (_what, text) => {
    expect(found(text, { ...HERE, localhost: false })).toEqual([]);
    expect(found(text)).toHaveLength(1);
  });

  it('takes other IPv4 addresses written as IPv6 for what they are', () => {
    const away: LinkSettings = { ...HERE, localhost: false };
    expect(found('http://[::ffff:192.168.1.5]:3000/', away)).toHaveLength(1);
  });

  it.each([
    ['a scheme only', 'http:// and https://'],
    ['another scheme', 'ftp://example.com/a javascript://x'],
    ['inside a word', 'xhttps://example.com'],
  ])('leaves %s alone', (_what, text) => {
    expect(found(text)).toEqual([]);
  });
});

describe('paths in output', () => {
  it.each([
    ['src/main.ts:12:5 - error TS2322', 'src/main.ts:12'],
    ['src/main.ts(12,5): error TS2322', 'src/main.ts:12'],
    ['  at run (/home/u/proj/src/a.js:3:9)', 'src/a.js:3'],
    ['  at file:///home/u/proj/src/a.mjs:7:1', 'src/a.mjs:7'],
    [' --> src/lib.rs:40:12', 'src/lib.rs:40'],
  ])('links %j', (text, label) => {
    expect(found(text).map(([, to]) => to)).toEqual([`file ${label}`]);
  });

  it("takes a Windows chat's paths and file URLs", () => {
    const win: LinkSettings = { ...HERE, files: { cwd: WIN, base: '' } };
    expect(found('C:\\Users\\me\\proj\\src\\a.ts:4:2', win)).toEqual([
      ['C:\\Users\\me\\proj\\src\\a.ts:4:2', 'file src/a.ts:4'],
    ]);
    expect(found('at file:///C:/Users/me/proj/src/a.mjs:7:1', win)).toEqual([
      ['file:///C:/Users/me/proj/src/a.mjs:7:1', 'file src/a.mjs:7'],
    ]);
  });

  it("takes relative paths from the process's folder, the chat's as the fallback", () => {
    const sub: LinkSettings = { ...HERE, files: { cwd: CWD, base: 'apps/web' } };
    const [l] = findTerminalLinks('src/a.ts:3 failed', sub);
    expect(l?.link).toEqual({
      kind: 'file',
      ref: { path: 'apps/web/src/a.ts', line: 3, fallback: 'src/a.ts' },
    });
    expect(findTerminalLinks('../../packages/x/b.ts', sub)[0]?.link).toEqual({
      kind: 'file',
      ref: { path: 'packages/x/b.ts' },
    });
    // Absolute ones are where they say.
    expect(findTerminalLinks('/home/u/proj/c/d.ts', sub)[0]?.link).toEqual({
      kind: 'file',
      ref: { path: 'c/d.ts' },
    });
  });

  it("knows where a command ran in the chat's folder, or that it ran outside it", () => {
    expect(folderIn('/home/u/proj', CWD)).toBe('');
    expect(folderIn('/home/u/proj/', CWD)).toBe('');
    expect(folderIn('/home/u/proj/apps/web', CWD)).toBe('apps/web');
    expect(folderIn('/home/u', CWD)).toBeNull();
    expect(folderIn('/home/u/proj2', CWD)).toBeNull();
    expect(folderIn('/tmp', CWD)).toBeNull();
    expect(folderIn('c:\\users\\me\\proj', WIN)).toBe('');
    expect(folderIn('C:\\Users\\me\\proj\\src', WIN)).toBe('src');
    expect(folderIn('D:\\proj', WIN)).toBeNull();
  });

  it('makes no path links without the files', () => {
    const none: LinkSettings = { ...HERE, files: null };
    expect(found('src/a.ts:3 and file:///home/u/proj/a.ts', none)).toEqual([]);
  });

  it('keeps a URL one link, not a URL and a path', () => {
    expect(found('http://localhost:5173/src/main.ts:3')).toEqual([
      ['http://localhost:5173/src/main.ts:3', 'http://localhost:5173/src/main.ts:3'],
    ]);
  });

  it.each([
    ['versions and packages', 'Done in 232ms using pnpm v11.1.2, corepack use pnpm@12.29.0'],
    ['a target', 'nx run my-web:serve:development --open'],
    ['a package path', 'the `@nx/vite/plugin` inferred targets'],
    ['a file outside', '/etc/hosts.txt and ../../../x.ts'],
    ['node internals', 'node:internal/modules/cjs/loader:1228'],
  ])('leaves %s alone', (_what, text) => {
    expect(found(text)).toEqual([]);
  });
});

describe('OSC 8 hyperlinks', () => {
  it('opens http(s) and files of the folder, nothing else', () => {
    expect(linkOf('https://example.com/', HERE)).toEqual({
      kind: 'url',
      url: 'https://example.com/',
    });
    expect(linkOf('file:///home/u/proj/src/a.ts', HERE)).toEqual({
      kind: 'file',
      ref: { path: 'src/a.ts' },
    });
    expect(linkOf('javascript:alert(1)', HERE)).toBeNull();
    expect(linkOf('file:///etc/passwd', HERE)).toBeNull();
  });

  it('knows a web link whose text is another address', () => {
    const url = linkOf('https://example.com/a', HERE)!;
    expect(showsAddress('https://example.com/a', url, HERE)).toBe(true);
    expect(showsAddress(' https://EXAMPLE.com/a ', url, HERE)).toBe(true);
    expect(showsAddress('https://example.org/a', url, HERE)).toBe(false);
    expect(showsAddress('the docs', url, HERE)).toBe(false);
    // Files open only in the app, whatever the text says.
    expect(showsAddress('a.ts', linkOf('file:///home/u/proj/src/a.ts', HERE)!, HERE)).toBe(true);
  });
});

describe('the link provider', () => {
  const write = (t: Terminal, d: string): Promise<void> => new Promise((r) => t.write(d, r));
  const links = (t: Terminal, row: number, s: LinkSettings = HERE) => {
    const open = vi.fn<(l: TerminalLink) => void>();
    let got: ILink[] | undefined;
    linkProvider(t, () => s, { open, hover: () => {} }).provideLinks(row, (l) => (got = l));
    return { got, open };
  };

  it('finds a link the terminal wrapped onto two rows, from either row', async () => {
    const t = new Terminal({ cols: 20, rows: 5 });
    await write(t, 'see https://example.com/a/long/path ok\r\nnext');
    for (const row of [1, 2]) {
      const { got } = links(t, row);
      expect(got).toHaveLength(1);
      expect(got![0]!.text).toBe('https://example.com/a/long/path');
      expect(got![0]!.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 15, y: 2 } });
    }
    expect(links(t, 3).got).toBeUndefined();
  });

  it('reads a full row as going on where output comes hard-wrapped (Windows)', async () => {
    // What a Windows shell under ConPTY sends at 41 columns: a line break at each full row.
    const t = new Terminal({ cols: 41, rows: 8 });
    await write(
      t,
      'ets. See https://nx.dev/recipes/vite/conf\r\nigure-vite#using-the-nx-vite-plugin-inste\r\nad-of-executors.\r\nhttps://x.io/a',
    );
    const url =
      'https://nx.dev/recipes/vite/configure-vite#using-the-nx-vite-plugin-instead-of-executors';
    for (const row of [1, 2, 3]) {
      const { got } = links(t, row, { ...HERE, hardWraps: true });
      expect(got?.map((l) => l.text)).toEqual([url]);
      expect(got![0]!.range).toEqual({ start: { x: 10, y: 1 }, end: { x: 15, y: 3 } });
    }
    // Elsewhere a line break ends the line.
    expect(links(t, 2).got).toBeUndefined();
    // A row that isn't full ends it: the next row's link is its own.
    const { got } = links(t, 4, { ...HERE, hardWraps: true });
    expect(got?.map((l) => [l.text, l.range.start])).toEqual([['https://x.io/a', { x: 1, y: 4 }]]);
  });

  it('keeps cells right past wide characters', async () => {
    const t = new Terminal({ cols: 40, rows: 3 });
    await write(t, '日本 http://localhost:3000/');
    const { got } = links(t, 1);
    // Two wide characters take four cells, then a space.
    expect(got![0]!.range).toEqual({ start: { x: 6, y: 1 }, end: { x: 27, y: 1 } });
  });

  it('opens on the left button only, not the middle (a paste on Linux) or right one', async () => {
    const t = new Terminal({ cols: 40, rows: 3 });
    await write(t, 'at src/a.ts:3');
    const { got, open } = links(t, 1);
    got![0]!.activate(new MouseEvent('mouseup', { button: 2 }), got![0]!.text);
    got![0]!.activate(new MouseEvent('mouseup', { button: 1 }), got![0]!.text);
    expect(open).not.toHaveBeenCalled();
    got![0]!.activate(new MouseEvent('mouseup', { button: 0 }), got![0]!.text);
    expect(open).toHaveBeenCalledWith({ kind: 'file', ref: { path: 'src/a.ts', line: 3 } });
  });

  it('opens nothing when the mouseup ends a selection (part of the link, to copy)', async () => {
    const t = new Terminal({ cols: 40, rows: 3 });
    await write(t, 'see https://example.com/a');
    const { got, open } = links(t, 1);
    vi.spyOn(t, 'hasSelection').mockReturnValue(true);
    got![0]!.activate(new MouseEvent('mouseup', { button: 0 }), got![0]!.text);
    expect(open).not.toHaveBeenCalled();
  });

  it('reads the text of a range, across rows', async () => {
    const t = new Terminal({ cols: 10, rows: 3 });
    await write(t, 'ab https://x.io/');
    expect(rangeText(t, { start: { x: 4, y: 1 }, end: { x: 6, y: 2 } })).toBe('https://x.io/');
    expect(rangeText(t, { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } })).toBe('ab');
  });
});
