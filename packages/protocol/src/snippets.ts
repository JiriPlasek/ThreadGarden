/**
 * Lines of a file the user sent from an editor (Add to chat). In a message a
 * snippet travels as a block marked with an id, like a paste's:
 *
 *     <file_lines id="ab12">
 *     src/greet.ts:5-9
 *     ```ts
 *     …the lines…
 *     ```
 *     </file_lines id="ab12">
 *
 * Claude reads the path and lines and the code; Threadgarden reads the block
 * back as the badge it was (a draft, a recalled message, history).
 */
export type FileSnippet = {
  path: string;
  /** 1-based, inclusive. */
  from: number;
  to: number;
  text: string;
  /** From the old side of a diff. */
  side?: 'before';
};

export type SnippetBlock = { start: number; end: number; id: string; snippet: FileSnippet };

/** `src/greet.ts:5-9`, `src/greet.ts:5`. */
export const snippetRef = (s: FileSnippet): string =>
  `${s.path}:${s.from === s.to ? s.from : `${s.from}-${s.to}`}`;

const BEFORE = ' (before the changes)';

/**
 * The path and lines, then the text in a code fence longer than any run of
 * backticks in it, named by the file's extension (only the characters a
 * language name has: a space or backtick would break the fence).
 */
export const snippetBody = (s: FileSnippet): string => {
  const runs = s.text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  const name = s.path.slice(s.path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const lang =
    dot > 0
      ? name
          .slice(dot + 1)
          .toLowerCase()
          .replace(/[^\w+#.-]/g, '')
      : '';
  return `${snippetRef(s)}${s.side ? BEFORE : ''}\n${fence}${lang}\n${s.text}\n${fence}`;
};

const closeOf = (id: string): string => `</file_lines id="${id}">`;

/** The marked block for `s`, without the blank lines a message puts around it. */
export const wrapSnippet = (id: string, s: FileSnippet): string =>
  `<file_lines id="${id}">\n${snippetBody(s)}\n${closeOf(id)}`;

/** Whether `id` can mark `text`: its closing marker isn't in it. */
export const snippetIdFits = (id: string, text: string): boolean => !text.includes(closeOf(id));

const HEAD = /^(.+):(\d+)(?:-(\d+))?( \(before the changes\))?$/;

const parseBody = (body: string): FileSnippet | null => {
  const lines = body.split('\n');
  if (lines.length < 3) return null;
  const head = HEAD.exec(lines[0]!);
  const fence = /^(`{3,})[^`\s]*$/.exec(lines[1]!);
  if (!head || !fence || lines.at(-1) !== fence[1]) return null;
  const from = Number(head[2]);
  return {
    path: head[1]!,
    from,
    to: head[3] ? Number(head[3]) : from,
    text: lines.slice(2, -1).join('\n'),
    ...(head[4] ? { side: 'before' as const } : {}),
  };
};

/** Every well-formed snippet block in `text`, in order. */
export const snippetBlocks = (text: string): SnippetBlock[] => {
  const blocks: SnippetBlock[] = [];
  const open = /<file_lines id="([a-f\d]{4})">\n/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(text))) {
    const close = `\n${closeOf(match[1]!)}`;
    const end = text.indexOf(close, open.lastIndex);
    if (end < 0) continue;
    const snippet = parseBody(text.slice(open.lastIndex, end));
    if (!snippet) continue;
    blocks.push({ start: match.index, end: end + close.length, id: match[1]!, snippet });
    open.lastIndex = end + close.length;
  }
  return blocks;
};
