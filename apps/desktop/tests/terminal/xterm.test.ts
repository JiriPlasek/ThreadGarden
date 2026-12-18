import type { IBufferRange, ILinkHandler } from '@xterm/xterm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { terms } from '../chat/fake-xterm';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));
const opened = vi.hoisted(() => [] as string[]);
vi.mock('../../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native')>()),
  openExternal: async (url: string) => {
    opened.push(url);
    return true;
  },
}));

import { createTerminal } from '../../src/lib/terminal/xterm';

/** A terminal whose first row shows `text`, and its OSC 8 hyperlink handler. */
const make = (text: string) => {
  const openFile = vi.fn();
  createTerminal(document.createElement('div'), {
    onInput: () => {},
    onResize: () => {},
    links: {
      settings: () => ({
        localhost: true,
        files: { cwd: '/home/u/proj', base: '' },
        hardWraps: false,
      }),
      openFile,
    },
  });
  const t = terms.at(-1)!;
  t.lines = [text];
  return { t, handler: t.options.linkHandler as ILinkHandler, openFile };
};

/** The cells of `text` on row 1 (1-based, the end included). */
const cells = (from: number, text: string): IBufferRange => ({
  start: { x: from, y: 1 },
  end: { x: from + text.length - 1, y: 1 },
});

const click = (button = 0): MouseEvent => new MouseEvent('mouseup', { button });

describe('OSC 8 hyperlinks in the terminal', () => {
  afterEach(() => {
    opened.length = 0;
    vi.restoreAllMocks();
  });

  it('opens a link that shows its own address without asking', () => {
    const ask = vi.spyOn(window, 'confirm');
    const { handler } = make('see https://example.com/a');
    handler.activate(click(), 'https://example.com/a', cells(5, 'https://example.com/a'));
    expect(ask).not.toHaveBeenCalled();
    expect(opened).toEqual(['https://example.com/a']);
  });

  it('asks before opening a link whose text shows another address, naming the real one', () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { handler } = make('see https://good.example/');
    const range = cells(5, 'https://good.example/');
    handler.activate(click(), 'https://evil.example/', range);
    expect(ask).toHaveBeenCalledWith(expect.stringContaining('https://evil.example/'));
    expect(opened).toEqual([]);
    ask.mockReturnValue(true);
    handler.activate(click(), 'https://evil.example/', range);
    expect(opened).toEqual(['https://evil.example/']);
  });

  it('opens a file of the folder without asking', () => {
    const ask = vi.spyOn(window, 'confirm');
    const { handler, openFile } = make('a.ts');
    handler.activate(click(), 'file:///home/u/proj/src/a.ts', cells(1, 'a.ts'));
    expect(ask).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith({ path: 'src/a.ts' });
  });

  it('opens on a left click only, not the middle button or after selecting', () => {
    const { t, handler } = make('https://example.com/');
    const range = cells(1, 'https://example.com/');
    handler.activate(click(1), 'https://example.com/', range);
    t.selection = 'example';
    handler.activate(click(), 'https://example.com/', range);
    expect(opened).toEqual([]);
    t.selection = '';
    handler.activate(click(), 'https://example.com/', range);
    expect(opened).toEqual(['https://example.com/']);
  });
});
