import { Prec, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { currentPlatform } from '#lib/shortcuts.js';

/**
 * Add to chat (`file-add-to-chat`): Alt+K on Windows and Linux, ⌘⌥K on macOS,
 * as in Claude's VS Code extension. Not Ctrl+Alt+K: on Windows that is AltGr,
 * which types a letter on many layouts (`ł` on Czech), and CodeMirror doesn't
 * look past that letter to the K key. AltGr+K types its letter, and on macOS
 * Option+K alone still types `˚`.
 *
 * `handler` gives what to run, or undefined (read-only, no chat): the key is
 * taken all the same, so it never types.
 */
export const addToChatKeymap = (
  handler: () => (() => void) | undefined,
  mac: boolean = currentPlatform() === 'mac',
): Extension =>
  Prec.highest(
    keymap.of([
      {
        key: mac ? 'Meta-Alt-k' : 'Alt-k',
        preventDefault: true,
        run: () => {
          const h = handler();
          h?.();
          return h !== undefined;
        },
      },
    ]),
  );
