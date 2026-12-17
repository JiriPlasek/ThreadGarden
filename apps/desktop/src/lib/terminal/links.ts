import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { findFileRefs, parseFileRef, refLabel, type FileRef } from '#lib/files/links.js';

/**
 * Links in a terminal's output (a process's tab, a `!` command's block): web
 * addresses open in the browser, paths of the chat's folder open its files,
 * like the paths in Claude's text (files/links.ts). A link is found in the
 * whole line, a long one the terminal wrapped onto several rows included.
 */

export type TerminalLink = { kind: 'url'; url: string } | { kind: 'file'; ref: FileRef };

export type LinkSettings = {
  /** Whether the machine's localhost is this device's: elsewhere its addresses aren't links. */
  localhost: boolean;
  /**
   * The chat's folder (`cwd`, absolute) and the folder the output's relative
   * paths start from (`base`, relative to it, '' for itself). Null: paths
   * aren't links (no chat here, or its files can't open).
   */
  files: { cwd: string; base: string } | null;
  /**
   * The output comes wrapped with line breaks (a Windows machine: ConPTY, the
   * shell under it), so the terminal never marks a row as going on in the
   * next. A full row (its last cell not blank) is taken as going on.
   */
  hardWraps: boolean;
};

/**
 * A web or file address: RFC 3986's characters, without `'` (a quote around
 * it, in output). It can't start inside a word (`xhttp://`).
 */
const ADDRESS = /\b(?:https?|file):\/\/[\w\-.~:/?#[\]@!$&()*+,;=%]+/gi;

/** How many more `open`s than `close`s `s` has. */
const unclosed = (s: string, open: string, close: string): number =>
  s.split(open).length - s.split(close).length;

/** Without what ends the sentence around it: `.`, `,`, `)` of `(see http://x)`. */
const trimAddress = (s: string): string => {
  for (;;) {
    if (/[.,:;!?]$/.test(s)) s = s.slice(0, -1);
    else if (s.endsWith(')') && unclosed(s, ')', '(') > 0) s = s.slice(0, -1);
    else if (s.endsWith(']') && unclosed(s, ']', '[') > 0) s = s.slice(0, -1);
    else return s;
  }
};

/** Hosts that are the machine itself. */
const LOOPBACK = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|\[::1?\]|0\.0\.0\.0)$/i;
/** Any-address hosts can't be opened; they serve on localhost too. */
const ANY = new Set(['0.0.0.0', '[::]']);

const webLink = (raw: string, localhost: boolean): TerminalLink | null => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (!localhost && LOOPBACK.test(url.hostname)) return null;
  if (ANY.has(url.hostname)) url.hostname = 'localhost';
  return { kind: 'url', url: url.href };
};

/** `file:///C:/x/a.ts:3` (Node's stack traces): a file of the folder, or null. */
const fileLink = (raw: string, files: LinkSettings['files']): TerminalLink | null => {
  if (!files) return null;
  let path = raw;
  try {
    path = decodeURI(raw);
  } catch {
    // Left as written.
  }
  const ref = parseFileRef(path, files.cwd);
  return ref ? { kind: 'file', ref } : null;
};

/** What an address (a found one, an OSC 8 hyperlink's) leads to, or null. */
export const linkOf = (address: string, s: LinkSettings): TerminalLink | null =>
  /^file:/i.test(address) ? fileLink(address, s.files) : webLink(address, s.localhost);

/** Every link in `text` (one line of output), with where it is. */
export const findTerminalLinks = (
  text: string,
  s: LinkSettings,
): { start: number; end: number; link: TerminalLink }[] => {
  const out: { start: number; end: number; link: TerminalLink }[] = [];
  // Paths are looked for with the addresses blanked out: `https://x/a.ts` is one link.
  let rest = text;
  for (const m of text.matchAll(ADDRESS)) {
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
    const address = trimAddress(m[0]);
    const link = linkOf(address, s);
    if (link) out.push({ start: m.index, end: m.index + address.length, link });
  }
  if (s.files) {
    for (const r of findFileRefs(rest, s.files.cwd, s.files.base)) {
      out.push({ start: r.start, end: r.end, link: { kind: 'file', ref: r.ref } });
    }
  }
  return out.sort((a, b) => a.start - b.start);
};

/** What hovering a link says it does. */
export const linkHint = (l: TerminalLink): string =>
  l.kind === 'url' ? `Open ${l.url} in the browser` : `Open ${refLabel(l.ref)}`;

/** At most this many rows of one wrapped line are read on each side of the row asked about. */
const MAX_ROWS = 32;

export type LinkActions = {
  /** A link clicked. */
  open(link: TerminalLink): void;
  /** The pointer is on a link now; null: on none. */
  hover(link: TerminalLink | null): void;
};

/**
 * Finds the links on a row of `term`'s buffer: the whole line it's part of
 * (the rows the terminal wrapped it onto) is read cell by cell, so a link
 * keeps its place past wide characters and across rows.
 */
export const linkProvider = (
  term: Terminal,
  settings: () => LinkSettings,
  actions: LinkActions,
): ILinkProvider => ({
  provideLinks(row, done) {
    const s = settings();
    const buf = term.buffer.active;
    const cell = buf.getNullCell();
    /** Whether row `r`'s line goes on in row `r + 1`. */
    const goesOn = (r: number): boolean => {
      const next = buf.getLine(r + 1);
      if (!next) return false;
      if (next.isWrapped) return true;
      const line = s.hardWraps ? buf.getLine(r) : undefined;
      if (!line?.getCell(line.length - 1, cell)) return false;
      return cell.getChars().trim() !== '';
    };
    const y = row - 1;
    let first = y;
    while (first > 0 && y - first < MAX_ROWS && goesOn(first - 1)) first--;
    let last = y;
    while (last - y < MAX_ROWS && goesOn(last)) last++;

    let text = '';
    /** The cell each UTF-16 unit of `text` is in. */
    const at: { x: number; y: number; width: number }[] = [];
    for (let r = first; r <= last; r++) {
      const line = buf.getLine(r);
      if (!line) break;
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell);
        const width = cell.getWidth();
        // The second half of a wide character.
        if (width === 0) continue;
        const chars = cell.getChars() || ' ';
        for (let i = 0; i < chars.length; i++) at.push({ x, y: r, width });
        text += chars;
      }
    }

    const links: ILink[] = findTerminalLinks(text, s).map(({ start, end, link }) => {
      const a = at[start]!;
      const b = at[end - 1]!;
      return {
        // 1-based, the end cell included.
        range: { start: { x: a.x + 1, y: a.y + 1 }, end: { x: b.x + b.width, y: b.y + 1 } },
        text: text.slice(start, end),
        activate: (e) => {
          // The left button, or the middle one (as in the chat); never the menu's.
          if (e.button === 0 || e.button === 1) actions.open(link);
        },
        hover: () => actions.hover(link),
        leave: () => actions.hover(null),
      };
    });
    done(links.length > 0 ? links : undefined);
  },
});
