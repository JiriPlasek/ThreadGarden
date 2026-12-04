import {
  imageTagNumbers,
  pasteLabel,
  pasteLines,
  replacePastes,
  type ImageRef,
  type ReturnedMessage,
} from '@threadgarden/protocol';

/**
 * A message sent earlier, recalled into the box (Up). `imageCount`: how many
 * images it had where only the count is kept (an away or moved copy).
 */
export type SentMessage = ReturnedMessage & { id: string; imageCount?: number };

export type Paste = { text: string; id: string };
const lineCounts = new WeakMap<Paste, number>();
/** Payloads stay out of the per-keystroke work after the first render. */
export const labelForPaste = (number: number, paste: Paste): string => {
  let lines = lineCounts.get(paste);
  if (lines === undefined) {
    lines = pasteLines(paste.text);
    lineCounts.set(paste, lines);
  }
  return `[Pasted text #${number} +${lines} lines]`;
};
/**
 * Lines of a file sent from the editor (Add to chat): 1-based and inclusive,
 * the text as the user saw it (unsaved edits too). `side`: the old side of a diff.
 */
export type ChatSnippet = {
  path: string;
  from: number;
  to: number;
  text: string;
  side?: 'before';
};
/** Registries retain removed attachments until send, so native undo can recover them. */
export type AttachmentsState = {
  images: Record<number, ImageRef>;
  pastes: Record<number, Paste>;
  nextImage: number;
  nextPaste: number;
  /** Add to chat's snippets, by their tag (`[src/a.ts:5-9]`). */
  snippets?: Record<string, ChatSnippet>;
};
export type ComposerDraft = { text: string; attachments: AttachmentsState };
export type Tag = {
  start: number;
  end: number;
  label: string;
  /** 0 for a snippet (its tag is its key). */
  number: number;
  kind: 'image' | 'paste' | 'snippet';
};

// ── Add to chat ───────────────────────────────────────────────────────────

/** A snippet carries at most this many lines (spec: "up to 200 lines"). */
export const SNIPPET_MAX_LINES = 200;

const rangeText = (s: ChatSnippet): string => (s.from === s.to ? `${s.from}` : `${s.from}-${s.to}`);

/** The badge: `[src/greet.ts:5-9]`, `[src/greet.ts:5-9 (before)]` for a diff's old side. */
export const snippetLabel = (s: ChatSnippet): string =>
  `[${s.path}:${rangeText(s)}${s.side ? ' (before)' : ''}]`;

const SNIPPET_TAG = /\[[^[\]\n]+?:\d+(?:-\d+)? ?(?:\(before\))?\]/g;

/** The snippet badges in `text` that stand for one of `state`'s snippets. */
export const snippetTagsIn = (text: string, state: AttachmentsState): Tag[] =>
  state.snippets
    ? [...text.matchAll(SNIPPET_TAG)]
        .filter((m) => state.snippets![m[0]])
        .map((m) => ({
          start: m.index,
          end: m.index + m[0].length,
          label: m[0],
          number: 0,
          kind: 'snippet' as const,
        }))
    : [];

/** `s` kept to its first `SNIPPET_MAX_LINES` lines, its range saying so. */
const capped = (s: ChatSnippet): ChatSnippet => {
  const lines = s.text.split('\n');
  const to = Math.min(s.to, s.from + SNIPPET_MAX_LINES - 1);
  if (lines.length <= SNIPPET_MAX_LINES && to === s.to) return s;
  return { ...s, to, text: lines.slice(0, SNIPPET_MAX_LINES).join('\n') };
};

/** `state` with the snippet added (cut to 200 lines), and the badge that stands for it. */
export const addSnippet = (
  state: AttachmentsState,
  snippet: ChatSnippet,
): { state: AttachmentsState; label: string } => {
  const s = capped(snippet);
  const label = snippetLabel(s);
  return { state: { ...state, snippets: { ...state.snippets, [label]: s } }, label };
};

/**
 * What a snippet becomes in the message (spec: "a quoted snippet headed by its
 * path and lines"): the path and lines, then the text in a code fence longer
 * than any run of backticks in it, named by the file's extension.
 */
export const snippetBlock = (s: ChatSnippet): string => {
  const runs = s.text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  const name = s.path.slice(s.path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const lang = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  const head = `${s.path}:${rangeText(s)}${s.side ? ' (before the changes)' : ''}`;
  return `${head}\n${fence}${lang}\n${s.text}\n${fence}`;
};

export const tagsIn = (text: string): Tag[] =>
  [...text.matchAll(/\[Image #([1-9]\d*)\]|\[Pasted text #([1-9]\d*) \+(\d+) lines\]/g)].map(
    (m) => ({
      start: m.index!,
      end: m.index! + m[0].length,
      label: m[0],
      number: Number(m[1] ?? m[2]),
      kind: m[1] ? 'image' : 'paste',
    }),
  );

export const emptyAttachments = (): AttachmentsState => ({
  images: {},
  pastes: {},
  nextImage: 1,
  nextPaste: 1,
});
export const longPaste = (text: string): boolean => pasteLines(text) > 8 || text.length > 800;
export const imageLabel = (number: number): string => `[Image #${number}]`;
export const nextNumber = (text: string, state: AttachmentsState, kind: Tag['kind']): number =>
  Math.max(
    kind === 'image' ? state.nextImage : state.nextPaste,
    ...tagsIn(text)
      .filter((t) => t.kind === kind)
      .map((t) => t.number + 1),
  );

/** Avoid closing a block with delimiter-looking text inside the pasted payload. */
export const pasteId = (text: string): string => {
  const seed = crypto.getRandomValues(new Uint16Array(1))[0]!;
  for (let i = 0; i < 65536; i++) {
    const id = ((seed + i) % 65536).toString(16).padStart(4, '0');
    if (!text.includes(`</pasted_content id="${id}">`)) return id;
  }
  throw new Error('Pasted text contains every paste delimiter. Paste it as plain text instead.');
};

export const expandPastes = (text: string, state: AttachmentsState): string => {
  let out = '';
  let start = 0;
  for (const tag of tagsIn(text)) {
    const paste = tag.kind === 'paste' ? state.pastes[tag.number] : undefined;
    if (!paste || tag.label !== labelForPaste(tag.number, paste)) continue;
    out +=
      text.slice(start, tag.start) +
      `\n\n<pasted_content id="${paste.id}">\n${paste.text}\n</pasted_content id="${paste.id}">\n\n`;
    start = tag.end;
  }
  return out + text.slice(start);
};

/**
 * Pastes and snippets expanded, each from its own tag in `text` (so a pasted
 * text that reads like a badge stays as pasted).
 */
const expandSnippets = (text: string, state: AttachmentsState): string => {
  const snippets = snippetTagsIn(text, state);
  if (snippets.length === 0) return expandPastes(text, state);
  let out = '';
  let start = 0;
  for (const tag of snippets) {
    out +=
      expandPastes(text.slice(start, tag.start), state) +
      `\n\n${snippetBlock(state.snippets![tag.label]!)}\n\n`;
    start = tag.end;
  }
  return out + expandPastes(text.slice(start), state);
};

/** The box holds a `!` command: its text starts with `!` (after leading spaces). */
export const isCommand = (text: string): boolean => /^\s*!/.test(text);

/**
 * The command of a `!` line: the text after the leading `!`, image tags left
 * out (images are never sent with a command) and each paste tag replaced by
 * its pasted text (a paste is text the user means to run), trimmed.
 */
export const commandText = (text: string, state: AttachmentsState): string => {
  const body = text.replace(/^\s*!/, '');
  let out = '';
  let start = 0;
  for (const tag of tagsIn(body)) {
    const paste = tag.kind === 'paste' ? state.pastes[tag.number] : undefined;
    if (tag.kind === 'paste' && (!paste || tag.label !== labelForPaste(tag.number, paste))) {
      continue;
    }
    out += body.slice(start, tag.start) + (paste?.text ?? '');
    start = tag.end;
  }
  return (out + body.slice(start)).trim();
};

const hasTag = (text: string) => {
  const tags = new Set(imageTagNumbers(text));
  return (image: ImageRef): image is ImageRef & { number: number } =>
    image.number !== undefined && tags.has(image.number);
};

/** A sent message's images by the tag each was sent with, for the tags `text` has. */
export const taggedImages = (text: string, images: readonly ImageRef[]): Record<number, ImageRef> =>
  Object.fromEntries(images.filter(hasTag(text)).map((image) => [image.number, image]));

/** A sent message's images that no tag in `text` stands for: shown (or tagged) on their own. */
export const untaggedImages = (text: string, images: readonly ImageRef[]): ImageRef[] => {
  const tagged = hasTag(text);
  return images.filter((image) => !tagged(image));
};

export const activeImages = (text: string, state: AttachmentsState): [number, ImageRef][] =>
  imageTagNumbers(text).flatMap((n) =>
    state.images[n] ? [[n, state.images[n]!] as [number, ImageRef]] : [],
  );

/** Only referenced, valid pastes get tiles; retained undo payloads stay hidden. */
export const activePastes = (
  text: string,
  state: AttachmentsState,
): { number: number; text: string }[] => {
  const active = new Map<number, string>();
  for (const tag of tagsIn(text)) {
    const paste = tag.kind === 'paste' ? state.pastes[tag.number] : undefined;
    if (paste && tag.label === labelForPaste(tag.number, paste)) active.set(tag.number, paste.text);
  }
  return [...active].map(([number, text]) => ({ number, text }));
};

/** The message to send: pastes expanded, each image with its tag's number (once, ascending). */
export const outgoing = (
  text: string,
  state: AttachmentsState,
): { text: string; images: ImageRef[] } => ({
  text: expandSnippets(text, state),
  images: activeImages(text, state).map(([number, image]) => ({ ...image, number })),
});

/** Clipboard attachments receive fresh numbers in the destination draft. */
export const importMessage = (
  value: string,
  images: ImageRef[],
  text: string,
  current: AttachmentsState,
): ComposerDraft => {
  const imported = restoreMessage(value, images);
  const attachments = { ...current, images: { ...current.images }, pastes: { ...current.pastes } };
  const labels = new Map<string, string>();
  for (const tag of tagsIn(imported.text)) {
    if (labels.has(tag.label)) continue;
    const image = tag.kind === 'image' ? imported.attachments.images[tag.number] : undefined;
    const paste = tag.kind === 'paste' ? imported.attachments.pastes[tag.number] : undefined;
    if (!image && !paste) continue;
    const number = nextNumber(text + imported.text, attachments, tag.kind);
    if (image) {
      attachments.images[number] = image;
      attachments.nextImage = number + 1;
      labels.set(tag.label, imageLabel(number));
    }
    if (paste) {
      attachments.pastes[number] = paste;
      attachments.nextPaste = number + 1;
      labels.set(tag.label, labelForPaste(number, paste));
    }
  }
  let result = '';
  let start = 0;
  for (const tag of tagsIn(imported.text)) {
    result += imported.text.slice(start, tag.start) + (labels.get(tag.label) ?? tag.label);
    start = tag.end;
  }
  return { text: result + imported.text.slice(start), attachments };
};

/** Collapse saved/wire text, consuming only the padding added by serialization. */
export const restoreMessage = (value: string, images: readonly ImageRef[] = []): ComposerDraft => {
  const state = emptyAttachments();
  let text = replacePastes(value, (block) => {
    const number = nextNumber(value, state, 'paste');
    state.pastes[number] = { text: block.text, id: block.id };
    state.nextPaste = number + 1;
    return pasteLabel(number, block.text);
  });
  state.images = taggedImages(text, images);
  // Images without a tag here (older scheduled messages, say) get one at the end.
  for (const image of untaggedImages(text, images)) {
    const number = nextNumber(text, state, 'image');
    state.images[number] = image;
    text += `${text && !/\s$/.test(text) ? ' ' : ''}${imageLabel(number)}`;
    state.nextImage = number + 1;
  }
  state.nextImage = nextNumber(text, state, 'image');
  return { text, attachments: state };
};

/**
 * Leaves out the `[Image #N]` tags no image stands for (a recalled message
 * whose images were not kept), with a space next to each: sent as they are,
 * they would read as images the message no longer carries.
 */
export const dropMissingImages = (
  text: string,
  state: AttachmentsState,
): { text: string; dropped: number } => {
  let dropped = 0;
  const kept = text.replace(/( ?)\[Image #([1-9]\d*)\]( ?)/g, (tag, before, n, after) => {
    if (state.images[Number(n)]) return tag;
    dropped++;
    return before && after ? ' ' : '';
  });
  return { text: kept, dropped };
};

/**
 * `draft` added to the registry `current` without replacing anything in it:
 * a tag whose number `current` already uses for another attachment gets the
 * next free one. Where undo is the platform's (the phone), any earlier text
 * it brings back keeps meaning the attachments it meant.
 */
export const keepNumbers = <T extends ComposerDraft>(draft: T, current: AttachmentsState): T => {
  const state = { ...current, images: { ...current.images }, pastes: { ...current.pastes } };
  const free = (kind: Tag['kind']): number =>
    Math.max(
      nextNumber(draft.text, state, kind),
      ...Object.keys(kind === 'image' ? state.images : state.pastes).map((n) => Number(n) + 1),
    );
  const labels = new Map<string, string>();
  for (const tag of tagsIn(draft.text)) {
    if (labels.has(tag.label)) continue;
    const image = tag.kind === 'image' ? draft.attachments.images[tag.number] : undefined;
    const paste = tag.kind === 'paste' ? draft.attachments.pastes[tag.number] : undefined;
    if (image) {
      const taken = state.images[tag.number];
      const number = taken && taken !== image ? free('image') : tag.number;
      state.images[number] = image;
      state.nextImage = Math.max(state.nextImage, number + 1);
      labels.set(tag.label, imageLabel(number));
    } else if (paste) {
      const taken = state.pastes[tag.number];
      const number = taken && taken !== paste ? free('paste') : tag.number;
      state.pastes[number] = paste;
      state.nextPaste = Math.max(state.nextPaste, number + 1);
      labels.set(tag.label, labelForPaste(number, paste));
    }
  }
  let text = '';
  let start = 0;
  for (const tag of tagsIn(draft.text)) {
    text += draft.text.slice(start, tag.start) + (labels.get(tag.label) ?? tag.label);
    start = tag.end;
  }
  return { ...draft, text: text + draft.text.slice(start), attachments: state };
};
