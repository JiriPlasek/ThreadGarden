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
 * Extensions whose default app can run code: "Open in editor" shows such a
 * file in its folder instead. As src-tauri/src/project_files.rs's `RUNNABLE`.
 */
const RUNNABLE = new Set(
  (
    'exe com bat cmd msi msc msp scr cpl pif lnk url reg inf ps1 psm1 psd1 vbs vbe js jse mjs cjs ' +
    'wsf wsh hta jar app command tool sh bash zsh csh ksh fish run bin appimage desktop py pyw rb ' +
    'pl php scpt applescript workflow action pkg dmg deb rpm apk appx msix application gadget ' +
    'settingcontent-ms library-ms scf xbap website'
  ).split(' '),
);

/** Opening this file with its default app could run it (it is shown in its folder instead). */
export const opensAsProgram = (path: string): boolean => RUNNABLE.has(extensionOf(path));
