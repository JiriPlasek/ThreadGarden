// What a terminal shows for a pseudo-terminal's output, without its escapes:
// the service's `!` transcript entries and the app's process output snippets.

const ESC = '\u001b';

/** Index just past the string-type escape (OSC, DCS, ...) that starts at `from`, ended by BEL or ST. */
const skipString = (raw: string, from: number): number => {
  for (let i = from; i < raw.length; i++) {
    if (raw[i] === '\u0007') return i + 1;
    if (raw[i] === ESC && raw[i + 1] === '\\') return i + 2;
  }
  return raw.length;
};

/** The text a terminal would show for what a command wrote to a pseudo-terminal. */
export const terminalText = (raw: string): string => {
  const lines: string[][] = [[]];
  let col = 0;
  const line = (): string[] => lines[lines.length - 1] as string[];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] as string;
    if (ch === ESC) {
      const next = raw[i + 1];
      if (next === '[') {
        // CSI: parameters, intermediates, then a final byte 0x40-0x7e.
        let j = i + 2;
        while (j < raw.length && (raw.charCodeAt(j) < 0x40 || raw.charCodeAt(j) > 0x7e)) j++;
        i = j + 1;
      } else if (next === ']' || next === 'P' || next === 'X' || next === '^' || next === '_') {
        i = skipString(raw, i + 2);
      } else if (next === undefined) {
        i++;
      } else {
        // Two-character escape, or one with intermediates (ESC ( B).
        let j = i + 1;
        while (j < raw.length && raw.charCodeAt(j) >= 0x20 && raw.charCodeAt(j) <= 0x2f) j++;
        i = j + 1;
      }
      continue;
    }
    i++;
    if (ch === '\r') {
      if (raw[i] === '\n') continue; // CRLF is handled as the line feed
      col = 0;
    } else if (ch === '\n') {
      lines.push([]);
      col = 0;
    } else if (ch === '\b') {
      col = Math.max(0, col - 1);
    } else if (ch >= ' ' || ch === '\t') {
      const l = line();
      while (l.length < col) l.push(' ');
      l[col] = ch;
      col++;
    }
  }
  const out = lines.map((l) => l.join('').replace(/ +$/, ''));
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
};
