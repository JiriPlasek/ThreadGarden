/**
 * Go to definition's keys and the name it asks about, without CodeMirror (the
 * editor's `definition.ts` and the tests' stand-in editor share them): F12,
 * and back or forward (Alt+←/→; on macOS Ctrl+- and Ctrl+Shift+-, as VS
 * Code), from `shortcuts.ts`.
 */
import { combosFor, matchesCombo, shortcut, type Platform } from '../shortcuts';

export type DefinitionKey = 'definition' | 'back' | 'forward';

/**
 * Which of go to definition's keys `e` is, if any. macOS's Ctrl+- and
 * Ctrl+Shift+- go by the character (`e.key`), as VS Code on macOS matches
 * punctuation, not by the physical key the other shortcuts use: "⌃-" then
 * holds on any layout (on a Czech one the US Minus key types "="), and
 * macOS's WebKit gives no layout map to name the physical key by instead.
 */
export const definitionKeyOf = (e: KeyboardEvent, platform: Platform): DefinitionKey | null => {
  if (e.isComposing) return null;
  if (combosFor(shortcut('file-definition'), platform).some((c) => matchesCombo(e, c, platform)))
    return 'definition';
  if (platform === 'mac') {
    if (!e.ctrlKey || e.metaKey || e.altKey) return null;
    if (e.key === '-' && !e.shiftKey) return 'back';
    if (e.shiftKey && (e.key === '_' || e.key === '-')) return 'forward';
    return null;
  }
  const [back, forward] = combosFor(shortcut('file-back'), platform);
  if (back && matchesCombo(e, back, platform)) return 'back';
  if (forward && matchesCombo(e, forward, platform)) return 'forward';
  return null;
};

/** A character of a name, by code point (astral-plane letters too). */
const WORD = /^[\p{L}\p{N}\p{Mn}\p{Mc}_$]$/u;
const isWord = (ch: string): boolean => ch !== '' && WORD.test(ch);

const pointAt = (s: string, i: number): string => {
  const c = s.codePointAt(i);
  return c === undefined ? '' : String.fromCodePoint(c);
};

const pointBefore = (s: string, i: number): string => {
  if (i <= 0) return '';
  const low = s.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = s.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return s.slice(i - 2, i);
  }
  return s[i - 1]!;
};

/**
 * The name at a 1-based line and column of `text` (or just before it); null
 * when none. Lines as the editor splits them (CRLF, CR, LF); the column in
 * UTF-16 units, as the editor's.
 */
export const nameAt = (text: string, line: number, column: number): string | null => {
  const s = text.split(/\r\n?|\n/)[line - 1] ?? '';
  let at = column - 1;
  if (at > 0 && pointBefore(s, at + 1).length === 2) at--;
  if (!isWord(pointAt(s, at))) {
    const before = pointBefore(s, at);
    if (!isWord(before)) return null;
    at -= before.length;
  }
  let from = at;
  let to = at + pointAt(s, at).length;
  for (let p = pointBefore(s, from); isWord(p); p = pointBefore(s, from)) from -= p.length;
  for (let p = pointAt(s, to); isWord(p); p = pointAt(s, to)) to += p.length;
  const name = s.slice(from, to);
  return /^\p{N}/u.test(name) ? null : name;
};
