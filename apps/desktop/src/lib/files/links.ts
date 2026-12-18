/**
 * Paths in a chat's text that open its files (spec "Claude in Threadgarden",
 * Links): `src/greet.ts`, `src/greet.ts:12`, `src/greet.ts:5-9`,
 * `src/greet.ts#L5-9`, `src/greet.ts(12,5): error` (tsc, MSBuild), and
 * absolute paths inside the chat's folder. Only files inside the folder are
 * links; whether one is still there is asked on click.
 *
 * In prose a path needs a folder (`src/a.ts`) or a line (`README.md:3`), so
 * words like "Node.js" or "e.g." stay text; a whole inline code span or a
 * markdown link's target may also be a bare name (`package.json`). URLs,
 * e-mail addresses, domains and version numbers never are.
 *
 * Route folders and files may have brackets (`src/routes/[slug]/+page.svelte`,
 * `pages/[id].tsx`), but only in a path with a folder, so `array[i].length`
 * and `see [1]` stay text.
 */

export type FileRef = {
  path: string;
  line?: number;
  endLine?: number;
  /**
   * A path written relative to a subfolder (a process's output) taken from the
   * chat's folder instead: tried when `path` isn't there.
   */
  fallback?: string;
};

/** `src/a.ts`, `src/a.ts:12`, `src/a.ts:5-9`. */
export const refLabel = (r: FileRef): string =>
  r.line === undefined
    ? r.path
    : `${r.path}:${r.line}${r.endLine !== undefined && r.endLine !== r.line ? `-${r.endLine}` : ''}`;

const looksWindows = (p: string): boolean => /^[A-Za-z]:([\\/]|$)/.test(p) || /^\\\\/.test(p);

/**
 * `raw` as a path relative to the chat's folder `cwd` (`/`-separated), or null
 * when it isn't inside it: absolute elsewhere, a `..` that leaves it, `~`,
 * the folder itself. Without a folder only relative paths are taken. A
 * Windows folder takes either separator and any case.
 */
export const projectPath = (raw: string, cwd: string): string | null => {
  if (!raw || raw.includes('\0') || raw.startsWith('~')) return null;
  const win = looksWindows(cwd);
  const sep = win ? /[\\/]+/ : /\/+/;
  const absolute = win ? looksWindows(raw) || /^[\\/]/.test(raw) : raw.startsWith('/');
  let rest = raw;
  if (absolute) {
    if (!cwd) return null;
    const root = cwd.split(sep).filter(Boolean);
    const parts = raw.split(sep).filter(Boolean);
    const same = (a: string, b: string): boolean =>
      win ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (parts.length <= root.length || !root.every((r, i) => same(r, parts[i]!))) return null;
    rest = parts.slice(root.length).join('/');
  } else if (win && /^[A-Za-z]:/.test(raw)) return null;
  const out: string[] = [];
  for (const part of rest.split(sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.length > 0 ? out.join('/') : null;
};

/** Domains people write without a scheme: `github.com/x`, `www.example.org`. */
const DOMAIN =
  /^(?:www\.|[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|ai|app|co|edu|gov|me|so|sh)$)/i;
/** Extensionless files that are files all the same. */
const NAMES =
  /^(?:makefile|dockerfile|gemfile|procfile|rakefile|license|licence|readme|changelog|notice|copying|authors|codeowners|justfile|vagrantfile)$/i;

/** The last part names a file: an extension with a letter, a dotfile, or a well-known name. */
const fileName = (name: string): boolean =>
  /^[\w@+~[-][\w@+~.[\]-]*\.[A-Za-z][\w-]{0,15}$/.test(name) ||
  /^\.[\w-][\w.-]*$/.test(name) ||
  NAMES.test(name);

/** A part whose brackets pair up, one or two deep: `[slug]`, `[[...slug]]`, `[id].tsx`. */
const BRACKETS = /^(?:[^[\]]|\[\[[^[\]]*\]\]|\[[^[\]]*\])*$/;

/**
 * `:12`, `:12-14`, `:12:5`, `#L12`, `#L12-14`, `#L12-L14`, `(12)`, `(12,5)` at
 * the end. The last two only in prose, just before a colon (CANDIDATE).
 */
const LINES = /(?::(\d+)(?:[-–](\d+))?(?::\d+)?|#L(\d+)(?:-L?(\d+))?|\((\d+)(?:,\d+)?\))$/;

const withLines = (path: string, from?: string, to?: string): FileRef => {
  const line = from === undefined ? undefined : Number(from);
  const end = to === undefined ? undefined : Number(to);
  if (line === undefined || !(line >= 1)) return { path };
  return end !== undefined && end > line ? { path, line, endLine: end } : { path, line };
};

/**
 * A ref from a candidate path with its line suffix. `prose`: it must have a
 * folder or a line. `base`: the folder relative paths start from (relative to
 * `cwd`). Null for anything that isn't a file inside the folder.
 */
const toRef = (candidate: string, cwd: string, prose: boolean, base = ''): FileRef | null => {
  let raw = candidate.replace(/^@/, '');
  const m = LINES.exec(raw);
  const from = m?.[1] ?? m?.[3] ?? m?.[5];
  const to = m?.[2] ?? m?.[4];
  if (m) raw = raw.slice(0, m.index);
  // tsc's `(12,5)` is a file only before its `: error`; alone it's a call (`console.log(1)`).
  if (m?.[5] !== undefined && !prose) return null;
  if (!raw || /\s/.test(raw) || /[<>"|?*`]/.test(raw)) return null;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw) || raw.startsWith('mailto:')) return null;
  const parts = raw.split(/[\\/]/).filter((p) => p !== '' && p !== '.');
  const name = parts.at(-1);
  if (!name || !fileName(name) || /[\\/]$/.test(raw)) return null;
  // Brackets only in a route path: never in `items[0].ts`, always in pairs.
  if (/[[\]]/.test(raw) && (parts.length < 2 || !parts.every((p) => BRACKETS.test(p)))) return null;
  // An e-mail address, or a domain written without its scheme.
  if (parts.some((p) => p.indexOf('@') > 0)) return null;
  const absolute = /^[\\/]/.test(raw) || looksWindows(raw);
  if (!absolute && DOMAIN.test(parts[0]!)) return null;
  if (prose && parts.length < 2 && from === undefined && !absolute) return null;
  const fromBase = !absolute && base !== '';
  const path = projectPath(fromBase ? `${base}/${raw}` : raw, cwd);
  if (!path) return null;
  const ref = withLines(path, from, to);
  const fallback = fromBase ? projectPath(raw, cwd) : null;
  return fallback && fallback !== path ? { ...ref, fallback } : ref;
};

/** A whole string (inline code, a link's target) as a file ref, or null. */
export const parseFileRef = (raw: string, cwd: string): FileRef | null => {
  const s = raw.trim().replace(/^file:\/\/(?=\/|[A-Za-z]:)/i, '');
  if (!s || s.startsWith('#')) return null;
  return toRef(s, cwd, false);
};

/**
 * A path-looking run: an optional drive or leading separator, then parts of
 * `[\w@+~.[\]-]` split by `/` or `\`, then an optional line suffix. It can't
 * start just after a word, a separator, a dot or a colon (`https://x/a.ts`).
 * A `(12,5)` suffix needs the colon tsc and MSBuild print after it
 * (`a.ts(12,5): error`): without one it's a call, `process.exit(1)`.
 */
const CANDIDATE =
  /(?<![\w/\\.:@~-])(?:[A-Za-z]:[\\/]|[\\/])?[\w@+~.[\]-]+(?:[\\/][\w@+~.[\]-]+)*(?::\d+(?:[-–]\d+)?(?::\d+)?|#L\d+(?:-L?\d+)?|\(\d+(?:,\d+)?\)(?=:))?/g;

/** How many more `open`s than `close`s `s` has. */
const unclosed = (s: string, open: string, close: string): number =>
  s.split(open).length - s.split(close).length;

/**
 * Every file ref in prose, with where it is. `base`: the folder its relative
 * paths start from, relative to `cwd` (a process's output; '' for `cwd`).
 */
export const findFileRefs = (
  text: string,
  cwd: string,
  base = '',
): { start: number; end: number; ref: FileRef }[] => {
  const out: { start: number; end: number; ref: FileRef }[] = [];
  for (const m of text.matchAll(CANDIDATE)) {
    let s = m[0];
    let start = m.index;
    // A bracket around the path (`[src/a.ts]`) isn't part of it: one that
    // opens in its first part and doesn't close there, or closes in its last.
    while (s.startsWith('[') && unclosed(s.split(/[\\/]/)[0]!, '[', ']') > 0) {
      s = s.slice(1);
      start += 1;
    }
    // Nor is a sentence's full stop.
    for (;;) {
      if (/[.~-]$/.test(s)) s = s.slice(0, -1);
      else if (s.endsWith(']') && unclosed(s.split(/[\\/]/).at(-1)!, ']', '[') > 0)
        s = s.slice(0, -1);
      else break;
    }
    const after = text[m.index + m[0].length];
    // Part of something longer: a URL's scheme, an e-mail's host.
    if (after === ':' && text.slice(m.index + m[0].length, m.index + m[0].length + 3) === '://')
      continue;
    const ref = toRef(s, cwd, true, base);
    if (ref) out.push({ start, end: start + s.length, ref });
  }
  return out;
};

const DATA = { path: 'filePath', line: 'fileLine', end: 'fileEnd' } as const;

const mark = (a: HTMLElement, ref: FileRef): void => {
  a.dataset[DATA.path] = ref.path;
  if (ref.line !== undefined) a.dataset[DATA.line] = String(ref.line);
  if (ref.endLine !== undefined) a.dataset[DATA.end] = String(ref.endLine);
  a.classList.add('file-link');
};

const fileLink = (doc: Document, ref: FileRef, text: string): HTMLAnchorElement => {
  const a = doc.createElement('a');
  a.href = `#${refLabel(ref)}`;
  a.textContent = text;
  mark(a, ref);
  return a;
};

/** The file ref a link made here carries, or null for any other link. */
export const fileRefOf = (el: Element): FileRef | null => {
  const d = (el as HTMLElement).dataset;
  const path = d?.[DATA.path];
  if (!path) return null;
  const line = d[DATA.line] ? Number(d[DATA.line]) : undefined;
  const end = d[DATA.end] ? Number(d[DATA.end]) : undefined;
  return { path, ...(line ? { line } : {}), ...(end ? { endLine: end } : {}) };
};

/** `node`'s text with each ref in it made a link. */
const linkText = (node: Text, cwd: string): void => {
  const text = node.data;
  const refs = findFileRefs(text, cwd);
  if (refs.length === 0) return;
  const doc = node.ownerDocument;
  const frag = doc.createDocumentFragment();
  let at = 0;
  for (const r of refs) {
    frag.append(text.slice(at, r.start), fileLink(doc, r.ref, text.slice(r.start, r.end)));
    at = r.end;
  }
  frag.append(text.slice(at));
  node.replaceWith(frag);
};

/**
 * Rendered (sanitized) markdown with paths of the folder made links: in text,
 * a whole inline `code`, and markdown links whose target is such a path. Code
 * blocks and the text of existing links stay as they are.
 */
export const linkifyHtml = (html: string, cwd: string): string => {
  const t = document.createElement('template');
  t.innerHTML = html;
  const root = t.content;
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    let target = href;
    try {
      target = decodeURI(href);
    } catch {
      // Left as written.
    }
    const ref = parseFileRef(target, cwd);
    if (ref) mark(a as HTMLElement, ref);
  }
  const texts: Text[] = [];
  const codes: HTMLElement[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => {
      if (n.nodeType === Node.ELEMENT_NODE) {
        const el = n as HTMLElement;
        if (el.tagName === 'PRE' || el.tagName === 'A' || el.tagName === 'BUTTON')
          return NodeFilter.FILTER_REJECT;
        if (el.tagName === 'CODE') {
          codes.push(el);
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n as Text);
  for (const node of texts) linkText(node, cwd);
  for (const code of codes) {
    const ref = parseFileRef(code.textContent ?? '', cwd);
    if (ref) {
      const a = fileLink(code.ownerDocument, ref, '');
      code.replaceWith(a);
      a.append(code);
    } else {
      for (const child of [...code.childNodes]) if (child instanceof Text) linkText(child, cwd);
    }
  }
  return t.innerHTML;
};
