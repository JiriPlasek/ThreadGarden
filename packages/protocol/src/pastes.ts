import { isOutputSnippet, snippetBlocks, snippetRef, type SnippetBlock } from './snippets.js';

/** CLI paste blocks use the same random id on both delimiters. */
export type PasteBlock = { start: number; end: number; id: string; text: string };

export const pasteBlocks = (text: string): PasteBlock[] => {
  const blocks: PasteBlock[] = [];
  const open = /<pasted_content id="([a-f\d]{4})">\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(text))) {
    const close = `</pasted_content id="${match[1]}">`;
    const end = text.indexOf(close, open.lastIndex);
    if (end < 0) continue;
    const raw = text.slice(open.lastIndex, end);
    const content = raw.replace(match[0].endsWith('\r\n') ? /\r?\n$/ : /\n$/, '');
    blocks.push({ start: match.index, end: end + close.length, id: match[1]!, text: content });
    open.lastIndex = end + close.length;
  }
  return blocks;
};

/**
 * `text` with each of `blocks` (in order, not overlapping) replaced by
 * `replace(block)`, together with the blank lines the CLI puts around one
 * (and the composer copies): `\n\n` before and after it, or a single `\n`
 * after it at the end of the message.
 */
const replaceBlocks = <B extends { start: number; end: number }>(
  text: string,
  blocks: readonly B[],
  replace: (block: B) => string,
): string => {
  let out = '';
  let start = 0;
  for (const block of blocks) {
    const before = text.slice(start, block.start);
    out += (before.endsWith('\n\n') ? before.slice(0, -2) : before) + replace(block);
    start = text.startsWith('\n\n', block.end)
      ? block.end + 2
      : text.slice(block.end) === '\n'
        ? block.end + 1
        : block.end;
  }
  return out + text.slice(start);
};

/** `text` with each paste block replaced by `replace(block)`, and its blank lines. */
export const replacePastes = (text: string, replace: (block: PasteBlock) => string): string =>
  replaceBlocks(text, pasteBlocks(text), replace);

export type AttachmentBlock =
  ({ kind: 'paste' } & PasteBlock) | ({ kind: 'snippet' } & SnippetBlock);

/**
 * The paste and snippet blocks of `text` in order. One inside another (a
 * pasted text that holds a snippet's markers) is part of the outer one.
 */
export const attachmentBlocks = (text: string): AttachmentBlock[] => {
  const all: AttachmentBlock[] = [
    ...pasteBlocks(text).map((b) => ({ kind: 'paste' as const, ...b })),
    ...snippetBlocks(text).map((b) => ({ kind: 'snippet' as const, ...b })),
  ].sort((a, b) => a.start - b.start);
  const out: AttachmentBlock[] = [];
  for (const b of all) if (b.start >= (out.at(-1)?.end ?? 0)) out.push(b);
  return out;
};

/** `text` with each paste and snippet block replaced by `replace(block)`, and its blank lines. */
export const replaceAttachments = (
  text: string,
  replace: (block: AttachmentBlock) => string,
): string => replaceBlocks(text, attachmentBlocks(text), replace);

/**
 * The prompt with each paste as the user put it, and the pastes: what goes to
 * the SDK (`inline_pastes`), so the CLI wraps them exactly as the terminal does.
 */
export const unwrapPastes = (text: string): { text: string; pastes: string[] } => {
  const pastes: string[] = [];
  const typed = replacePastes(text, (block) => {
    pastes.push(block.text);
    return block.text;
  });
  return { text: typed, pastes };
};

/** The distinct numbers of the `[Image #N]` tags in `text`, ascending. */
export const imageTagNumbers = (text: string): number[] =>
  [...new Set([...text.matchAll(/\[Image #([1-9]\d*)\]/g)].map((m) => Number(m[1])))].sort(
    (a, b) => a - b,
  );

export const pasteLines = (text: string): number => text.split(/\r\n|\r|\n/).length;
export const pasteLabel = (number: number, text: string): string =>
  `[Pasted text #${number} +${pasteLines(text)} lines]`;

/** Readable text for titles, notifications and compact message previews. */
export const messagePreview = (text: string): string => {
  let out = '';
  let start = 0;
  let pastes = 0;
  for (const block of attachmentBlocks(text)) {
    out +=
      text.slice(start, block.start) +
      (block.kind === 'paste'
        ? pasteLabel(++pastes, block.text)
        : isOutputSnippet(block.snippet)
          ? `[${block.snippet.name} output]`
          : `[${snippetRef(block.snippet)}${block.snippet.side ? ' (before)' : ''}]`);
    start = block.end;
  }
  return out + text.slice(start);
};
