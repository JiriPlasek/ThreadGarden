/**
 * The file editor's save and format keys, as in VS Code: Mod+S saves
 * (formatting first while format on save is on), Shift+Alt+F formats without
 * saving, and Mod+K then S saves once without formatting.
 *
 * Mod+K is also the quick switcher. Inside the editor it waits up to
 * `CHORD_WAIT_MS` for S; any other key, or the wait running out, opens the
 * switcher as before, with a letter typed meanwhile in its search (Esc just
 * ends the wait; so does the editor losing focus: `cancel`). Mod+K is read
 * by its letter (`event.key`), as the window's switcher key is, so both
 * agree on every layout; S and F also by their place (`event.code`), as VS
 * Code does, so Alt changing the character doesn't matter. Mod is Ctrl, ⌘
 * on macOS.
 *
 * Plain DOM, no CodeMirror: `editor.ts` installs it ahead of the editor's own
 * keys, the tests' fake editor the same way.
 */
export const CHORD_WAIT_MS = 1000;

export type SaveKeyActions = {
  save: () => void;
  saveUnformatted: () => void;
  format: () => void;
  /** `typed`: the character typed after Mod+K, for the switcher's search. */
  openSwitcher: (typed?: string) => void;
};

export type SaveKeys = {
  /** True when the key was one of these (the caller stops it there). */
  keydown: (e: KeyboardEvent) => boolean;
  /** Ends a wait for S without opening anything (the editor goes away). */
  cancel: () => void;
};

/**
 * The key at `code` (VS Code's place for it), or the letter itself where a
 * layout (Dvorak, say) puts it elsewhere: either works.
 */
const is = (e: KeyboardEvent, letter: string): boolean =>
  e.code === `Key${letter.toUpperCase()}` || e.key.toLowerCase() === letter;

/** Keys pressed on their own while the second key of Mod+K S is awaited. */
const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS']);

export const createSaveKeys = (
  actions: SaveKeyActions,
  o: { mac: boolean; waitMs?: number },
): SaveKeys => {
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const end = (): void => {
    clearTimeout(waiting);
    waiting = undefined;
  };
  return {
    keydown: (e) => {
      if (e.isComposing) return false;
      const mod = o.mac ? e.metaKey : e.ctrlKey;
      const otherMod = o.mac ? e.ctrlKey : e.metaKey;
      if (waiting !== undefined) {
        if (MODIFIERS.has(e.key)) return false;
        end();
        // S with Mod still held counts too (Ctrl+K Ctrl+S).
        if (is(e, 's') && !e.altKey && !e.shiftKey && !otherMod) actions.saveUnformatted();
        else if (e.key !== 'Escape') {
          const typed = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
          actions.openSwitcher(typed ? e.key : undefined);
        }
        return true;
      }
      const plainMod = mod && !otherMod && !e.altKey && !e.shiftKey;
      if (plainMod && e.key.toLowerCase() === 'k') {
        waiting = setTimeout(() => {
          waiting = undefined;
          actions.openSwitcher();
        }, o.waitMs ?? CHORD_WAIT_MS);
        return true;
      }
      if (plainMod && is(e, 's')) {
        actions.save();
        return true;
      }
      if (e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey && is(e, 'f')) {
        actions.format();
        return true;
      }
      return false;
    },
    cancel: end,
  };
};
