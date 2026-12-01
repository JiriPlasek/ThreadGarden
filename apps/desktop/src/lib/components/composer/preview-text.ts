/** A hover preview shows this much of a paste; laying out megabytes on hover would stall the UI. */
export const PREVIEW_LINES = 400;
export const PREVIEW_CHARS = 20_000;

/** The same breaks a paste's "+N lines" label counts (`pasteLines`). */
const breaks = (): RegExp => /\r\n|\r|\n/g;

/** Lines from `start` to the end, not counting an empty line after a final break. */
const linesFrom = (text: string, start: number): number => {
  if (start >= text.length) return 0;
  const pattern = breaks();
  pattern.lastIndex = start;
  let lines = 1;
  let last = -1;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    lines++;
    last = m.index + m[0].length;
  }
  return last === text.length ? lines - 1 : lines;
};

const plural = (n: number): string => `${n.toLocaleString()} more ${n === 1 ? 'line' : 'lines'}`;

/** The start of `text` a preview renders, and a note on what it leaves out (null when nothing). */
export const previewText = (
  text: string,
  maxLines = PREVIEW_LINES,
  maxChars = PREVIEW_CHARS,
): { shown: string; more: string | null } => {
  // Where the last shown line ends and the next one starts.
  let end = text.length;
  let next = text.length;
  const pattern = breaks();
  for (let line = 1, m = pattern.exec(text); m && m.index <= maxChars; m = pattern.exec(text)) {
    if (line++ === maxLines) {
      end = m.index;
      next = m.index + m[0].length;
      break;
    }
  }
  if (end <= maxChars) {
    const rest = linesFrom(text, next);
    return rest === 0
      ? { shown: text, more: null }
      : { shown: text.slice(0, end), more: `… ${plural(rest)}` };
  }
  // The character cap falls inside a line: never split a surrogate pair.
  let cut = maxChars;
  const before = text.charCodeAt(cut - 1);
  if (before >= 0xd800 && before <= 0xdbff) cut--;
  const pattern2 = breaks();
  pattern2.lastIndex = cut;
  const lineBreak = pattern2.exec(text);
  const rest = lineBreak ? linesFrom(text, lineBreak.index + lineBreak[0].length) : 0;
  const shown = text.slice(0, cut);
  // The cap landed right on a line break: that line is shown whole.
  if (lineBreak?.index === cut) return { shown, more: rest === 0 ? null : `… ${plural(rest)}` };
  return {
    shown,
    more: rest === 0 ? '… rest of this line' : `… rest of this line and ${plural(rest)}`,
  };
};
