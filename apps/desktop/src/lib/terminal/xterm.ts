import type { ShellSize } from '@threadgarden/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { terminalLook } from '#lib/components/chat/shell-theme.js';
import type { FileRef } from '#lib/files/links.js';
import { openExternal } from '#lib/native.js';
import {
  isClick,
  linkHint,
  linkOf,
  linkProvider,
  rangeText,
  showsAddress,
  type LinkSettings,
  type TerminalLink,
} from './links.js';

/**
 * A full reset (ESC c) sent through `write`. xterm only queues what is
 * written and draws it later, while `reset()` acts at once: output still
 * queued would land after the reset and show twice. In the data, the reset
 * takes its turn after everything written before it.
 */
const RESET = '\u001bc';

export type TerminalOptions = {
  /** Keystrokes (and the terminal's own replies to live output). */
  onInput(d: string): void;
  /** The size it has now, when `sendSize` finds it changed. */
  onResize(s: ShellSize): void;
  /**
   * Draws at this size, the caller sizing it (`sendSize` offers the width it
   * would fit). Without it the terminal fills `el` and follows its size.
   */
  size?: ShellSize;
  scrollback?: number;
  disableStdin?: boolean;
  /** After each write is drawn. */
  onDrawn?(): void;
  /**
   * The output's links (terminal/links.ts), underlined under the pointer: web
   * addresses open in the browser, paths with `openFile`.
   */
  links: {
    settings(): LinkSettings;
    openFile(ref: FileRef): void;
  };
};

export type TerminalHandle = {
  term: Terminal;
  /** New output; `reset`: everything again, the terminal cleared first. */
  write(d: string, reset?: boolean): void;
  /** Output shown once before (the scrollback, drawn first): its replies to queries are dropped. */
  replay(d: string): void;
  /** The selected text, as the terminal shows it. */
  selection(): string;
  /** Tells `onResize` the size (the same twice in a row is skipped); a filling one fits `el` first. */
  sendSize(): void;
  /** The next `sendSize` sends even an unchanged size. */
  forgetSize(): void;
  dispose(): void;
};

/**
 * An xterm terminal in `el`, themed like the app (and following its theme),
 * for a `!` command's block and a process's output tab.
 */
export const createTerminal = (el: HTMLElement, o: TerminalOptions): TerminalHandle => {
  const fixed = o.size !== undefined;

  const open = (l: TerminalLink): void => {
    if (l.kind === 'url') void openExternal(l.url).catch(() => {});
    else o.links.openFile(l.ref);
  };
  /** The link under the pointer says what it opens (a tooltip). */
  const hover = (l: TerminalLink | null): void => {
    if (l) el.title = linkHint(l);
    else el.removeAttribute('title');
  };
  /** An OSC 8 hyperlink: opened like a found link, never by the webview (R23). */
  const hyperlink = (uri: string): TerminalLink | null => linkOf(uri, o.links.settings());

  const term = new Terminal({
    cols: o.size?.cols ?? 80,
    rows: o.size?.rows ?? 24,
    ...(o.scrollback !== undefined ? { scrollback: o.scrollback } : {}),
    disableStdin: o.disableStdin ?? false,
    convertEol: false,
    linkHandler: {
      // file:// ones too: `linkOf` takes only http(s) and the folder's files.
      allowNonHttpProtocols: true,
      activate: (e, uri, range) => {
        const l = hyperlink(uri);
        if (!l || !isClick(term, e)) return;
        // Its text may name another address than the one it opens: asked, as xterm itself does.
        if (
          l.kind === 'url' &&
          !showsAddress(rangeText(term, range), l, o.links.settings()) &&
          !window.confirm(`Open ${l.url} in the browser?\n\nThe link's text shows another address.`)
        )
          return;
        open(l);
      },
      hover: (_e, uri) => hover(hyperlink(uri)),
      leave: () => hover(null),
    },
    ...terminalLook(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.registerLinkProvider(linkProvider(term, o.links.settings, { open, hover }));
  term.open(el);

  /**
   * How many replays of output the terminal already showed (the scrollback, a
   * redraw) are written but not drawn yet: while any is, the replies it makes
   * to queries in them (cursor position, colours) are dropped, since the
   * command asked those long ago.
   */
  let replays = 0;
  const replay = (text: string): void => {
    replays++;
    term.write(text, () => {
      replays--;
      o.onDrawn?.();
    });
  };
  term.onData((data) => {
    if (replays === 0) o.onInput(data);
  });

  let lastSent = '';
  const sendSize = (): void => {
    let size: ShellSize;
    if (fixed) {
      const dims = fit.proposeDimensions();
      if (!dims || !(dims.cols >= 2)) return;
      size = { cols: dims.cols, rows: term.rows };
    } else {
      try {
        fit.fit();
      } catch {
        // Not laid out (hidden): keep the size it has.
      }
      size = { cols: term.cols, rows: term.rows };
      if (!(size.cols >= 2 && size.rows >= 2)) return;
    }
    const key = `${size.cols}x${size.rows}`;
    if (key === lastSent) return;
    lastSent = key;
    o.onResize(size);
  };

  const watchLook = new MutationObserver(() => {
    const l = terminalLook();
    term.options.fontFamily = l.fontFamily;
    term.options.theme = l.theme;
  });
  watchLook.observe(document.documentElement, { attributes: true });
  // A filling terminal follows its element's size.
  const watchSize =
    !fixed && typeof ResizeObserver === 'function' ? new ResizeObserver(() => sendSize()) : null;
  watchSize?.observe(el);

  return {
    term,
    write: (d, reset) => {
      if (reset) replay(RESET + d);
      else term.write(d, () => o.onDrawn?.());
    },
    replay,
    selection: () => term.getSelection(),
    sendSize,
    forgetSize: () => {
      lastSent = '';
    },
    dispose: () => {
      watchSize?.disconnect();
      watchLook.disconnect();
      term.dispose();
    },
  };
};
