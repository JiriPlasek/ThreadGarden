/**
 * Go to definition's keys and the name it asks about, without CodeMirror (the
 * editor's `definition.ts` and the tests' stand-in editor share them): F12,
 * and back or forward (Alt+←/→; on macOS Ctrl+- and Ctrl+Shift+-, as VS
 * Code), from `shortcuts.ts`.
 */
import { combosFor, matchesCombo, shortcut, type Platform } from '../shortcuts';

export type DefinitionKey = 'definition' | 'back' | 'forward';

/** Which of go to definition's keys `e` is, if any. */
export const definitionKeyOf = (e: KeyboardEvent, platform: Platform): DefinitionKey | null => {
  if (e.isComposing) return null;
  if (combosFor(shortcut('file-definition'), platform).some((c) => matchesCombo(e, c, platform)))
    return 'definition';
  const [back, forward] = combosFor(shortcut('file-back'), platform);
  if (back && matchesCombo(e, back, platform)) return 'back';
  if (forward && matchesCombo(e, forward, platform)) return 'forward';
  return null;
};

const WORD = /[\p{L}\p{N}_$]/u;

/** The name at a 1-based line and column of `text` (or just before it); null when none. */
export const nameAt = (text: string, line: number, column: number): string | null => {
  const lines = text.split('\n');
  const s = lines[line - 1] ?? '';
  let at = column - 1;
  if (!WORD.test(s[at] ?? '')) at--;
  if (at < 0 || !WORD.test(s[at] ?? '')) return null;
  let from = at;
  let to = at + 1;
  while (from > 0 && WORD.test(s[from - 1]!)) from--;
  while (to < s.length && WORD.test(s[to]!)) to++;
  const name = s.slice(from, to);
  return /^\p{N}/u.test(name) ? null : name;
};
