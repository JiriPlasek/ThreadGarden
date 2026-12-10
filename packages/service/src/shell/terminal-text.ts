// What the spike found about the CLI's `!` entries:
// docs/superpowers/specs/2026-11-22-shell-commands-spike-results.md ("Constants for the build").

/** The CLI's own output limit (results doc: OUTPUT_LIMIT). */
export const OUTPUT_LIMIT = 30000;

/** Goes above the kept end, inside `<bash-stdout>` (results doc: CUT_NOTE). ‹N› is the full length. */
export const CUT_NOTE = 'Output too large (‹N› characters); only the last 30000 are kept.';

/** The CLI writes the command and its output as two user entries (results doc: ENTRY_SHAPE). */
export const ENTRY_SHAPE: 'one' | 'two' = 'two';

/** The CLI HTML-escapes `<` and `>` in output (results doc: ENTRY_FORMAT, TAGS_ESCAPED). */
export const TAGS_ESCAPED = true;

/** A `shouldQuery: false` message is not echoed on the SDK stream (results doc: ECHOES). */
export const ECHOES = false;

export { terminalText } from '@threadgarden/protocol';

/**
 * Text up to OUTPUT_LIMIT unchanged; past it the end, from a line start, under
 * CUT_NOTE. `total` is the full output's length when `text` is already its end.
 */
export const limitOutput = (text: string, total = text.length): string => {
  if (text.length <= OUTPUT_LIMIT) return text;
  let kept = text.slice(text.length - OUTPUT_LIMIT);
  const lineBreak = kept.indexOf('\n');
  if (lineBreak >= 0) kept = kept.slice(lineBreak + 1);
  return `${CUT_NOTE.replace('‹N›', String(total))}\n${kept}`;
};

const escapeTags = (s: string): string =>
  TAGS_ESCAPED ? s.replace(/</g, '&lt;').replace(/>/g, '&gt;') : s;

/** The user entries to append for a finished `!` command, as the CLI writes them. */
export const bashEntry = (command: string, output: string): string[] => {
  const input = `<bash-input>${command}</bash-input>`;
  const result = `<bash-stdout>${escapeTags(output)}</bash-stdout><bash-stderr></bash-stderr>`;
  return ENTRY_SHAPE === 'two' ? [input, result] : [`${input}\n${result}`];
};
