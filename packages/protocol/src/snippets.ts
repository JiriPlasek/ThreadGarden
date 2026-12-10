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

/**
 * Recent output of a process the user sent to Claude. It travels as a
 * `<process_output id="ab12">` block headed by `name · command · folder`
 * (the folder left out when empty), then the text in a fence. The text has
 * its ANSI escapes stripped already.
 */
export type OutputSnippet = {
  kind: 'output';
  name: string;
  command: string;
  /** The run folder, relative to the project; empty for the project itself. */
  folder: string;
  text: string;
};

export type Snippet = FileSnippet | OutputSnippet;

export const isOutputSnippet = (s: Snippet): s is OutputSnippet =>
  'kind' in s && s.kind === 'output';

export type SnippetBlock = { start: number; end: number; id: string; snippet: Snippet };

/** `src/greet.ts:5-9`, `src/greet.ts:5`. */
export const snippetRef = (s: FileSnippet): string =>
  `${s.path}:${s.from === s.to ? s.from : `${s.from}-${s.to}`}`;

const SEP = ' · ';
const BEFORE = ' (before the changes)';

/**
 * The path and lines, then the text in a code fence longer than any run of
 * backticks in it, named by the file's extension (only the characters a
 * language name has: a space or backtick would break the fence).
 */
export const snippetBody = (s: Snippet): string => {
  const runs = s.text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  if (isOutputSnippet(s)) {
    const head = [s.name, s.command, ...(s.folder ? [s.folder] : [])].join(SEP);
    return `${head}\n${fence}text\n${s.text}\n${fence}`;
  }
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

type Tag = 'file_lines' | 'process_output';

const closeOf = (tag: Tag, id: string): string => `</${tag} id="${id}">`;

/** The marked block for `s`, without the blank lines a message puts around it. */
export const wrapSnippet = (id: string, s: Snippet): string => {
  const tag: Tag = isOutputSnippet(s) ? 'process_output' : 'file_lines';
  return `<${tag} id="${id}">\n${snippetBody(s)}\n${closeOf(tag, id)}`;
};

/** Whether `id` can mark `text`: neither closing marker is in it. */
export const snippetIdFits = (id: string, text: string): boolean =>
  !text.includes(closeOf('file_lines', id)) && !text.includes(closeOf('process_output', id));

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

const parseOutput = (body: string): OutputSnippet | null => {
  const lines = body.split('\n');
  if (lines.length < 3) return null;
  const fence = /^(`{3,})text$/.exec(lines[1]!);
  if (!fence || lines.at(-1) !== fence[1]) return null;
  const [name, ...rest] = lines[0]!.split(SEP);
  if (!name || rest.length === 0) return null;
  const folder = rest.length > 1 ? rest.pop()! : '';
  return {
    kind: 'output',
    name,
    command: rest.join(SEP),
    folder,
    text: lines.slice(2, -1).join('\n'),
  };
};

/** Every well-formed snippet block in `text`, in order. */
export const snippetBlocks = (text: string): SnippetBlock[] => {
  const blocks: SnippetBlock[] = [];
  const open = /<(file_lines|process_output) id="([a-f\d]{4})">\n/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(text))) {
    const tag = match[1] as Tag;
    const id = match[2]!;
    const close = `\n${closeOf(tag, id)}`;
    const end = text.indexOf(close, open.lastIndex);
    if (end < 0) continue;
    const body = text.slice(open.lastIndex, end);
    const snippet = tag === 'file_lines' ? parseBody(body) : parseOutput(body);
    if (!snippet) continue;
    blocks.push({ start: match.index, end: end + close.length, id, snippet });
    open.lastIndex = end + close.length;
  }
  return blocks;
};
