/**
 * Paths of files in a chat's project (`files.*`): relative to the chat's
 * working folder, `/` separators on every platform, `''` the folder itself.
 */

/** The last part of a path: `src/a.ts` → `a.ts`. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The folder a path is in: `src/a.ts` → `src`, `a.ts` → `''`. */
export const parentOf = (path: string): string => {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
};

/** `folder` + `name`, the folder `''` being the project itself. */
export const joinPath = (folder: string, name: string): string =>
  folder === '' ? name : `${folder}/${name}`;

/** Every folder above a path, outermost first: `a/b/c.ts` → `['a', 'a/b']`. */
export const ancestorsOf = (path: string): string[] => {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
};

/** `path` is `root` or inside it (relative paths, `/`-separated). */
export const isUnder = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}/`);

/** Where `path` is once `from` is renamed to `to`; null when it isn't `from` or under it. */
export const movedPath = (path: string, from: string, to: string): string | null =>
  path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : null;

/** The extension, lower case and without the dot (`''` for none; a dotfile has none). */
export const extensionOf = (path: string): string => {
  const name = baseName(path);
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase();
};

/**
 * What a tab shows for each path: its name, and where two open files share
 * one, as much of their folders as tells them apart (`src/a.ts`, `lib/a.ts`).
 */
export const tabLabels = (paths: readonly string[]): Map<string, string> => {
  const labels = new Map<string, string>();
  const unique = [...new Set(paths)];
  const parts = new Map(unique.map((p) => [p, p.split('/')]));
  for (const path of unique) {
    const mine = parts.get(path)!;
    const name = mine.at(-1)!;
    const twins = unique.filter((p) => p !== path && baseName(p) === name);
    let depth = 1;
    // One more folder until no twin ends the same way.
    while (
      depth < mine.length &&
      twins.some((t) => parts.get(t)!.slice(-depth).join('/') === mine.slice(-depth).join('/'))
    ) {
      depth++;
    }
    labels.set(path, mine.slice(-depth).join('/'));
  }
  return labels;
};

/** Bytes as people read them: `512 B`, `12.3 KB`, `4.0 MB`. */
export const sizeText = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Extensions whose default app only shows the file: "Open in editor" opens
 * these; anything else (a script, a program, a kind that may carry macros
 * such as doc or xml, a kind nobody listed) is shown in its folder. As
 * src-tauri/src/project_files.rs's `OPENABLE`.
 */
export const OPENABLE: ReadonlySet<string> = new Set(
  (
    'txt md markdown mdx rst adoc org log csv tsv json jsonc json5 yaml yml toml ini cfg conf ' +
    'properties env xsd html htm css scss sass less lock diff patch tex bib srt vtt ts tsx ' +
    'mts cts vue svelte astro c h cc cpp cxx hpp hh hxx rs go java kt kts swift m mm cs fs ' +
    'dart scala clj cljs edn ex exs erl hrl hs elm ml mli zig nim lua r sql graphql gql proto ' +
    'prisma tf tfvars hcl gradle cmake mk sol ' +
    'png jpg jpeg gif webp bmp ico svg tif tiff avif heic ' +
    'pdf docx xlsx pptx odt ods odp rtf ' +
    'mp3 wav ogg oga flac m4a aac opus mp4 m4v mov webm mkv avi'
  ).split(' '),
);

/** Files without an extension that open, by name (lower case). As `OPENABLE_NAMES` there. */
export const OPENABLE_NAMES: ReadonlySet<string> = new Set(
  'makefile dockerfile license licence readme changelog authors contributors notice copying gemfile procfile'.split(
    ' ',
  ),
);

/**
 * Settings files named by a dot and a word (`.gitignore`), the word in lower
 * case. Windows reads all of such a name as the extension, so there a dot
 * name opens only when its word is here or in `OPENABLE`. As
 * `OPENABLE_DOTFILES` there.
 */
export const OPENABLE_DOTFILES: ReadonlySet<string> = new Set(
  (
    'gitignore gitattributes gitmodules gitkeep mailmap editorconfig dockerignore npmrc nvmrc ' +
    'yarnrc prettierrc prettierignore eslintrc eslintignore stylelintrc babelrc browserslistrc ' +
    'bashrc zshrc profile bash_profile vimrc inputrc node-version python-version ruby-version ' +
    'tool-versions clang-format htaccess'
  ).split(' '),
);

/** Whether this app runs on Windows (where "Open in editor" reads names as Windows does). */
export const onWindows = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /^win/i.test(nav.userAgentData?.platform || nav.platform || '');
};

/**
 * "Open in editor" shows this file in its folder instead of opening it (it
 * isn't a kind known to be a document; the app also does so for an
 * executable file, which only it can tell). On Windows the kind is read as
 * Windows reads it. As `known_kind` there.
 */
export const showsInFolder = (path: string, windows: boolean = onWindows()): boolean => {
  const name = baseName(path).toLowerCase();
  if (name === '') return true;
  const i = name.lastIndexOf('.');
  if (windows) {
    // Windows drops trailing dots and spaces (`a.cmd.` runs as `a.cmd`), and
    // `a.txt:x.cmd` names a stream of `a.txt`.
    if (/[. ]$/.test(name) || name.includes(':')) return true;
    // `.gitignore`: all of it is the extension on Windows.
    if (i === 0) {
      const word = name.slice(1);
      return !(OPENABLE.has(word) || OPENABLE_DOTFILES.has(word));
    }
    // No extension (`LICENSE`): the shell may look for `LICENSE.cmd` beside it.
    return i < 0 || !OPENABLE.has(name.slice(i + 1));
  }
  // A dot file (`.gitignore`, `.envrc`) is settings, read by its tools.
  if (i === 0) return false;
  if (i > 0) return !OPENABLE.has(name.slice(i + 1));
  return !OPENABLE_NAMES.has(name);
};
