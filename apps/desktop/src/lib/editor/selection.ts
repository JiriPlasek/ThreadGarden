import type { Text } from '@codemirror/state';

/** Lines of a file the user picked to send (Add to chat): 1-based, inclusive. */
export type LineSelection = { from: number; to: number; text: string };

/**
 * What Add to chat sends from a selection `anchor`…`head` in `doc`: the
 * selected text exactly, with the lines it spans; nothing selected, the line
 * under the cursor. A selection that ends at the very start of a line (whole
 * lines picked by dragging down) doesn't count that line.
 */
export const linesOf = (doc: Text, anchor: number, head: number): LineSelection => {
  const start = Math.min(anchor, head);
  const end = Math.max(anchor, head);
  if (start === end) {
    const line = doc.lineAt(start);
    return { from: line.number, to: line.number, text: line.text };
  }
  const first = doc.lineAt(start);
  const last = doc.lineAt(end);
  const to = last.from === end && last.number > first.number ? last.number - 1 : last.number;
  return { from: first.number, to, text: doc.sliceString(start, end) };
};
