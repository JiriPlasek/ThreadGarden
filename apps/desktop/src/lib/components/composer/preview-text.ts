/** A hover preview shows this much of a paste; laying out megabytes on hover would stall the UI. */
export const PREVIEW_LINES = 400;
export const PREVIEW_CHARS = 20_000;

const lineCount = (text: string): number => {
  let lines = text ? 1 : 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  return lines;
};

/** The start of `text` a preview renders, and a note on what it leaves out (null when nothing). */
export const previewText = (
  text: string,
  maxLines = PREVIEW_LINES,
  maxChars = PREVIEW_CHARS,
): { shown: string; more: string | null } => {
  let end = -1;
  for (let line = 0; line < maxLines; line++) {
    end = text.indexOf('\n', end + 1);
    if (end === -1 || end >= maxChars) break;
  }
  const cut = end === -1 ? Math.min(text.length, maxChars) : Math.min(end, maxChars);
  if (cut >= text.length) return { shown: text, more: null };
  const shown = text.slice(0, cut);
  const lines = lineCount(text) - lineCount(shown);
  const more =
    lines > 0
      ? `… ${lines.toLocaleString()} more ${lines === 1 ? 'line' : 'lines'}`
      : `… ${(text.length - cut).toLocaleString()} more characters`;
  return { shown, more };
};
