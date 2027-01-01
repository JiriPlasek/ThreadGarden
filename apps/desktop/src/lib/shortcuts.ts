/**
 * Every keyboard shortcut (and the few mouse gestures) Threadgarden implements, in
 * one place: the shortcuts dialog and tooltips are written from this list.
 * Each entry must match a real handler (see the component named in its comment).
 */
import { onWindows } from './files/paths';

/** macOS shows ⌘ and the other modifier glyphs; Windows and Linux show Ctrl+…. */
export type Platform = 'mac' | 'other';

/**
 * One key of a combination. `Mod` is Ctrl on Windows/Linux and ⌘ on macOS;
 * `Ctrl` is the Control key on every platform; `Cmd` is ⌘ on macOS and left
 * out elsewhere (`Cmd+Alt+K`: ⌥⌘K, Alt+K). Other names: `Shift`, `Alt`,
 * `Enter`, `Esc`, `Tab`, `Space`, `Delete`, `Home`, `End`, `PageUp`,
 * `PageDown`, `Up`, `Down`, `Left`, `Right`, the mouse gestures `Click`,
 * `MiddleClick`, `DoubleClick` and `Drag`, or a printable character (`K`, `/`, `?`,
 * `@`, `=`, …).
 */
export type Key = string;
export type Combo = readonly Key[];

export const SHORTCUT_GROUPS = [
  'Global',
  'Tabs',
  'Chat list',
  'Composer',
  'Pickers',
  'Files',
  'Git',
  'Editor',
  'Interface',
] as const;
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

export type Shortcut = {
  id: string;
  group: ShortcutGroup;
  /**
   * Alternative combinations: any of them does it (or, for an editor key, each
   * its own half of the description: "up or down").
   */
  combos: readonly Combo[];
  /** macOS's own combinations where they differ, one for each of `combos`. */
  mac?: readonly Combo[];
  description: string;
  /** Listed only while the composer's "Enter sends the message" setting has this value. */
  enterToSend?: boolean;
};

export const SHORTCUTS: readonly Shortcut[] = [
  // Global — QuickSwitcher, KeyboardShortcutsDialog, TabsBar (new chat), the dialogs.
  {
    id: 'quick-switcher',
    group: 'Global',
    combos: [['Mod', 'K']],
    description: 'Open the quick switcher (chats, projects, messages and commands)',
  },
  {
    id: 'shortcuts',
    group: 'Global',
    combos: [['Mod', '/'], ['?']],
    description: 'Show keyboard shortcuts',
  },
  {
    id: 'new-chat',
    group: 'Global',
    combos: [['Mod', 'N']],
    description: 'Start a new chat (in the selected project)',
  },
  {
    id: 'close-dialog',
    group: 'Global',
    combos: [['Esc']],
    description: 'Close a dialog or menu',
  },

  // Tabs — ChatPane's keys, TabsBar and ChatTabRow (each group's tab row), TabDrag.
  {
    id: 'tab-close',
    group: 'Tabs',
    combos: [['Mod', 'W']],
    description:
      "Close the focused group's active tab (a chat's file or diff tab when one is in front)",
  },
  {
    id: 'tab-close-click',
    group: 'Tabs',
    combos: [['MiddleClick']],
    description: 'Close the tab under the pointer',
  },
  {
    id: 'tab-next',
    group: 'Tabs',
    combos: [['Ctrl', 'Tab']],
    description:
      "Next tab of the focused group (the chat's own while a file or diff tab is in front)",
  },
  {
    id: 'tab-previous',
    group: 'Tabs',
    combos: [['Ctrl', 'Shift', 'Tab']],
    description:
      "Previous tab of the focused group (the chat's own while a file or diff tab is in front)",
  },
  {
    id: 'tab-arrows',
    group: 'Tabs',
    combos: [['Left'], ['Right']],
    description: 'Previous or next tab (focus on a tab)',
  },
  {
    id: 'tab-ends',
    group: 'Tabs',
    combos: [['Home'], ['End']],
    description: 'First or last tab (focus on a tab)',
  },
  {
    id: 'tab-move',
    group: 'Tabs',
    combos: [
      ['Ctrl', 'Shift', 'Left'],
      ['Ctrl', 'Shift', 'Right'],
    ],
    description: 'Move the focused tab left or right in its group',
  },
  {
    id: 'tab-delete',
    group: 'Tabs',
    combos: [['Delete']],
    description: 'Close the focused tab',
  },
  {
    id: 'tab-drag',
    group: 'Tabs',
    combos: [['Drag']],
    description:
      "Drag a tab to a group's edge to split, to its middle or its tab row to move it there (Esc cancels)",
  },
  {
    id: 'group-split',
    group: 'Tabs',
    combos: [['Mod', '\\']],
    description: "Split right: the chat's active tab into a new group beside it",
  },
  {
    id: 'group-move',
    group: 'Tabs',
    combos: [
      ['Mod', 'Alt', 'Left'],
      ['Mod', 'Alt', 'Right'],
    ],
    description: "Move the chat's active tab to the previous or next group",
  },
  {
    id: 'group-focus',
    group: 'Tabs',
    combos: [
      ['Mod', '1'],
      ['Mod', '2'],
      ['Mod', '3'],
      ['Mod', '4'],
    ],
    description: "Focus the chat's first, second, third or fourth group",
  },

  // Chat list — ChatList.
  {
    id: 'chat-rename',
    group: 'Chat list',
    combos: [['F2']],
    description: 'Rename the focused chat in the list, or the current chat elsewhere',
  },
  {
    id: 'list-move',
    group: 'Chat list',
    combos: [['Up'], ['Down']],
    description: 'Move through the chats',
  },
  {
    id: 'list-threads',
    group: 'Chat list',
    combos: [['Left'], ['Right']],
    description: 'Fold or unfold threads, or return to their coordinator',
  },
  {
    id: 'list-page',
    group: 'Chat list',
    combos: [['PageUp'], ['PageDown']],
    description: 'Move a page of chats at a time',
  },
  {
    id: 'list-ends',
    group: 'Chat list',
    combos: [['Home'], ['End']],
    description: 'First or last chat',
  },
  {
    id: 'list-open',
    group: 'Chat list',
    combos: [['Enter'], ['Space']],
    description: 'Open the selected chat',
  },
  {
    id: 'list-from-search',
    group: 'Chat list',
    combos: [['Down']],
    description: 'From the search field, go to the list',
  },
  {
    id: 'list-clear-search',
    group: 'Chat list',
    combos: [['Esc']],
    description: 'Clear the search',
  },
  // v1.2 §3 buckets and multi-select — ChatList.
  {
    id: 'list-archive',
    group: 'Chat list',
    combos: [['E']],
    description: 'Archive the selected chats (or the one under the cursor)',
  },
  {
    id: 'list-hold',
    group: 'Chat list',
    combos: [['H']],
    description: 'Put on hold: choose until when and add a note',
  },
  {
    id: 'list-activate',
    group: 'Chat list',
    combos: [['A']],
    description: 'Make active (back from On hold or Archived)',
  },
  {
    id: 'list-select-toggle',
    group: 'Chat list',
    combos: [['Mod', 'Click']],
    description: 'Add a chat to the selection, or remove it',
  },
  {
    id: 'list-select-range',
    group: 'Chat list',
    combos: [['Shift', 'Click']],
    description: 'Select a range of chats',
  },
  {
    id: 'list-select-cursor',
    group: 'Chat list',
    combos: [['Shift', 'Space']],
    description: 'Add the chat under the cursor to the selection, or remove it',
  },
  {
    id: 'list-select-section',
    group: 'Chat list',
    combos: [['Mod', 'A']],
    description: "Select every chat of the cursor's section (else of the first one in view)",
  },
  {
    id: 'list-select-clear',
    group: 'Chat list',
    combos: [['Esc']],
    description: 'Clear the selection',
  },

  // Composer — Composer (send, new line, pickers' triggers, paste), ChatView (Esc), PermissionCard.
  {
    id: 'composer-send',
    group: 'Composer',
    combos: [['Enter']],
    description: 'Send the message (queued while Claude works)',
    enterToSend: true,
  },
  {
    id: 'composer-newline',
    group: 'Composer',
    combos: [['Shift', 'Enter']],
    description: 'New line',
    enterToSend: true,
  },
  {
    id: 'composer-send-mod',
    group: 'Composer',
    combos: [['Mod', 'Enter']],
    description: 'Send the message (queued while Claude works)',
    enterToSend: false,
  },
  {
    id: 'composer-newline-plain',
    group: 'Composer',
    combos: [['Enter'], ['Shift', 'Enter']],
    description: 'New line',
    enterToSend: false,
  },
  {
    id: 'composer-stop',
    group: 'Composer',
    combos: [['Esc']],
    description: 'Stop Claude while it is working (queued messages come back to the box)',
  },
  {
    id: 'composer-recall-queued',
    group: 'Composer',
    combos: [['Up']],
    description: 'Take the last queued message back to edit it (in an empty message box)',
  },
  {
    id: 'composer-recall-older',
    group: 'Composer',
    combos: [['Up']],
    description:
      'Bring back a message you sent (in an empty message box; then from the first line, an older one)',
  },
  {
    id: 'composer-recall-newer',
    group: 'Composer',
    combos: [['Down']],
    description:
      'A newer sent message, from the last line; past the newest, the box as it was before',
  },
  {
    id: 'composer-mention',
    group: 'Composer',
    combos: [['@']],
    description: 'Mention a file or folder',
  },
  {
    id: 'composer-accept-suggestion',
    group: 'Composer',
    combos: [['Tab']],
    description: 'Accept the suggested reply',
  },
  {
    id: 'composer-command',
    group: 'Composer',
    combos: [['/']],
    description: 'Slash commands (at the start of the message)',
  },
  {
    id: 'composer-paste',
    group: 'Composer',
    combos: [['Mod', 'V']],
    description: 'Paste images, or a file path as a mention',
  },
  {
    id: 'permission-feedback-close',
    group: 'Composer',
    combos: [['Esc']],
    description: 'Close the "Deny with feedback" field of a permission request',
  },

  // Pickers — Composer (the @ and / pickers), QuickSwitcher.
  {
    id: 'picker-move',
    group: 'Pickers',
    combos: [['Up'], ['Down']],
    description: 'Move through the suggestions',
  },
  {
    id: 'picker-pick',
    group: 'Pickers',
    combos: [['Enter'], ['Tab']],
    description: 'Insert the selected file or command',
  },
  {
    id: 'picker-close',
    group: 'Pickers',
    combos: [['Esc']],
    description: 'Close the suggestions',
  },
  {
    id: 'switcher-move',
    group: 'Pickers',
    combos: [['Up'], ['Down']],
    description: 'Quick switcher: move through the results',
  },
  {
    id: 'switcher-choose',
    group: 'Pickers',
    combos: [['Enter']],
    description: 'Quick switcher: open the chat or run the command',
  },

  // Files — FileTab and lib/editor/save-keys.ts (the editor), FilesPanel (the tree), QuickOpen.
  {
    id: 'file-save',
    group: 'Files',
    combos: [['Mod', 'S']],
    description: 'Save the file (formatted first while "Format files on save" is on)',
  },
  {
    id: 'file-save-unformatted',
    group: 'Files',
    combos: [['Mod', 'K']],
    description: 'Then S: save the file once without formatting (in the editor)',
  },
  {
    id: 'file-format',
    group: 'Files',
    combos: [['Shift', 'Alt', 'F']],
    description: "Format the file with the project's formatter, without saving",
  },
  {
    id: 'quick-open',
    group: 'Files',
    combos: [['Mod', 'P']],
    description: "Open a file of the chat's folder by name (quick open)",
  },
  {
    // Claude in Threadgarden: FileTab and DiffTab (the editor's keymap, `editor.ts`).
    id: 'file-add-to-chat',
    group: 'Files',
    combos: [['Cmd', 'Alt', 'K']],
    description: "Add the selected lines (or the cursor's line) to the chat",
  },
  {
    // Go to definition: FileTab, the editor's `definition.ts` (keys in `definition-keys.ts`).
    id: 'file-definition',
    group: 'Files',
    combos: [['F12']],
    description: 'Go to the definition of the name at the cursor',
  },
  {
    id: 'file-definition-click',
    group: 'Files',
    combos: [['Mod', 'Click']],
    description: 'Go to the definition of the name clicked (underlined while the key is held)',
  },
  {
    id: 'file-back',
    group: 'Files',
    combos: [
      ['Alt', 'Left'],
      ['Alt', 'Right'],
    ],
    // On macOS matched by the character "-", on any layout (`definition-keys.ts`).
    mac: [
      ['Ctrl', '-'],
      ['Ctrl', 'Shift', '-'],
    ],
    description: 'Go back or forward to where you were before going to a definition',
  },
  {
    // Blame in the editor (`lib/editor/blame.ts`): Alt+B, ⌥⌘B on macOS.
    id: 'file-blame-card',
    group: 'Files',
    combos: [['Cmd', 'Alt', 'B']],
    description: "Show the commit that last changed the cursor's line (in the editor)",
  },
  {
    id: 'file-tree-move',
    group: 'Files',
    combos: [['Up'], ['Down']],
    description: 'Move through the files (focus in the Files panel)',
  },
  {
    id: 'file-tree-folder',
    group: 'Files',
    combos: [['Right'], ['Left']],
    description: 'Open or close a folder',
  },
  {
    id: 'file-tree-open',
    group: 'Files',
    combos: [['Enter']],
    description: 'Open the file in a tab',
  },

  // Editor — VS Code's keys in a file or diff tab (lib/editor/vscode-keys.ts), on
  // the physical keys; inside the editor they never do anything else.
  {
    id: 'editor-comment',
    group: 'Editor',
    combos: [['Mod', '/']],
    description: 'Comment or uncomment the line (or the selected lines)',
  },
  {
    id: 'editor-block-comment',
    group: 'Editor',
    combos: [['Shift', 'Alt', 'A']],
    description: 'Comment or uncomment the selection as a block',
  },
  {
    id: 'editor-move-line',
    group: 'Editor',
    combos: [
      ['Alt', 'Up'],
      ['Alt', 'Down'],
    ],
    description: 'Move the line up or down',
  },
  {
    id: 'editor-copy-line',
    group: 'Editor',
    combos: [
      ['Shift', 'Alt', 'Up'],
      ['Shift', 'Alt', 'Down'],
    ],
    description: 'Copy the line up or down',
  },
  {
    id: 'editor-delete-line',
    group: 'Editor',
    combos: [['Mod', 'Shift', 'K']],
    description: 'Delete the line',
  },
  {
    id: 'editor-insert-line',
    group: 'Editor',
    combos: [
      ['Mod', 'Enter'],
      ['Mod', 'Shift', 'Enter'],
    ],
    description: 'Start a new line below or above',
  },
  {
    id: 'editor-next-match',
    group: 'Editor',
    combos: [['Mod', 'D']],
    description: 'Select the next match of the selection too',
  },
  {
    id: 'editor-all-matches',
    group: 'Editor',
    combos: [['Mod', 'Shift', 'L']],
    description: 'Select every match of the selection (or of the word)',
  },
  {
    id: 'editor-add-cursor',
    group: 'Editor',
    combos: [
      ['Ctrl', 'Alt', 'Up'],
      ['Ctrl', 'Alt', 'Down'],
    ],
    mac: [
      ['Mod', 'Alt', 'Up'],
      ['Mod', 'Alt', 'Down'],
    ],
    description: 'Add a cursor on the line above or below',
  },
  {
    id: 'editor-add-cursor-click',
    group: 'Editor',
    combos: [['Alt', 'Click']],
    description: 'Add a cursor where you click',
  },
  {
    id: 'editor-box-select',
    group: 'Editor',
    combos: [['Shift', 'Alt', 'Drag']],
    description: 'Select a box of text (a cursor on each line)',
  },
  {
    id: 'editor-indent',
    group: 'Editor',
    combos: [
      ['Mod', ']'],
      ['Mod', '['],
    ],
    description: 'Indent or outdent the lines',
  },
  {
    id: 'file-search',
    group: 'Editor',
    combos: [['Mod', 'F']],
    description: 'Find in the file',
  },
  {
    id: 'editor-replace',
    group: 'Editor',
    combos: [['Ctrl', 'H']],
    mac: [['Mod', 'Alt', 'F']],
    description: 'Replace in the file',
  },
  {
    id: 'file-goto-line',
    group: 'Editor',
    combos: [['Ctrl', 'G']],
    description: 'Go to a line',
  },
  {
    id: 'editor-fold',
    group: 'Editor',
    combos: [
      ['Ctrl', 'Shift', '['],
      ['Ctrl', 'Shift', ']'],
    ],
    mac: [
      ['Mod', 'Alt', '['],
      ['Mod', 'Alt', ']'],
    ],
    description: 'Fold or unfold the block at the cursor',
  },

  // Git — the Git panel's commit box (CommitBox); its own keys act only where the focus is.
  {
    id: 'git-commit',
    group: 'Git',
    combos: [['Mod', 'Enter']],
    description: "Commit the staged changes (in the Git panel's commit box)",
  },

  // Interface — ChatView (Activity, Tasks, Files, Git and Processes panels), AppShell (interface size), Resizable (column dividers), MachineRows (the machines' order).
  {
    id: 'activity-toggle',
    group: 'Interface',
    combos: [['Mod', '.']],
    description: 'Show or hide the Activity panel (agents and background processes)',
  },
  {
    id: 'tasks-toggle',
    group: 'Interface',
    combos: [['Mod', 'Shift', 'T']],
    description: "Show or hide the Tasks panel (the agent's to-do list)",
  },
  {
    id: 'files-toggle',
    group: 'Interface',
    combos: [['Mod', 'Shift', 'E']],
    description: "Show or hide the Files panel (the chat's folder and what it changed)",
  },
  {
    id: 'git-toggle',
    group: 'Interface',
    combos: [['Mod', 'Shift', 'G']],
    description: "Show or hide the Git panel (the chat's repository: changes, commits, branches)",
  },
  {
    id: 'processes-toggle',
    group: 'Interface',
    combos: [['Mod', 'Shift', 'J']],
    description:
      "Show or hide the Processes panel (the chat's folder's scripts and saved commands)",
  },
  {
    id: 'scale-up',
    group: 'Interface',
    combos: [
      ['Mod', '='],
      ['Mod', '+'],
    ],
    description: 'Larger interface',
  },
  {
    id: 'scale-down',
    group: 'Interface',
    combos: [['Mod', '-']],
    description: 'Smaller interface',
  },
  {
    id: 'scale-reset',
    group: 'Interface',
    combos: [['Mod', '0']],
    description: 'Default interface size',
  },
  {
    id: 'resize-arrows',
    group: 'Interface',
    combos: [['Left'], ['Right']],
    description: 'Narrow or widen a column (focus on its divider; with Shift in bigger steps)',
  },
  {
    id: 'resize-arrows-vertical',
    group: 'Interface',
    combos: [['Up'], ['Down']],
    description: 'Make the groups above and below smaller or larger (focus on their divider)',
  },
  {
    id: 'resize-ends',
    group: 'Interface',
    combos: [['Home'], ['End']],
    description: 'Narrowest or widest column (focus on its divider)',
  },
  {
    id: 'resize-reset',
    group: 'Interface',
    combos: [['DoubleClick']],
    description: "Reset a column's width (on its divider)",
  },
  {
    id: 'split-equal',
    group: 'Interface',
    combos: [['DoubleClick']],
    description: 'Make the groups beside each other equal (on a divider between them)',
  },
  {
    id: 'machine-move',
    group: 'Interface',
    combos: [
      ['Alt', 'Up'],
      ['Alt', 'Down'],
    ],
    description: 'Move a machine up or down in the order (in the Machines window)',
  },
];

/** The shortcuts that apply with the given composer setting. */
export const shortcutsFor = (opts: { enterToSend: boolean }): Shortcut[] =>
  SHORTCUTS.filter((s) => s.enterToSend === undefined || s.enterToSend === opts.enterToSend);

/** A shortcut's combinations on a platform (macOS has its own for a few editor keys). */
export const combosFor = (s: Shortcut, platform: Platform = currentPlatform()): readonly Combo[] =>
  platform === 'mac' && s.mac ? s.mac : s.combos;

/** Looks up a shortcut by id (throws on a typo, so a renamed entry fails loudly in tests). */
export const shortcut = (id: string): Shortcut => {
  const s = SHORTCUTS.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown shortcut: ${id}`);
  return s;
};

type NavigatorLike = { platform?: string; userAgentData?: { platform?: string } };

/** macOS (or iOS) from `userAgentData.platform`, else `navigator.platform`. */
export const detectPlatform = (nav: NavigatorLike | undefined): Platform => {
  const name = nav?.userAgentData?.platform || nav?.platform || '';
  return /mac|iphone|ipad/i.test(name) ? 'mac' : 'other';
};

/** The platform of this window. */
export const currentPlatform = (): Platform =>
  detectPlatform(typeof navigator === 'undefined' ? undefined : (navigator as NavigatorLike));

/** F2 belongs to the list cursor first, then to the open chat; popups own their keys. */
export const isChatRenameKey = (e: KeyboardEvent): boolean =>
  e.key === 'F2' &&
  !e.ctrlKey &&
  !e.metaKey &&
  !e.altKey &&
  !e.shiftKey &&
  !e.repeat &&
  !e.isComposing &&
  !e.defaultPrevented &&
  !document.querySelector(
    '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"])',
  );

const LABELS: Record<Platform, Record<string, string>> = {
  other: { Mod: 'Ctrl', Ctrl: 'Ctrl', Shift: 'Shift', Alt: 'Alt' },
  mac: { Mod: '⌘', Cmd: '⌘', Ctrl: '⌃', Shift: '⇧', Alt: '⌥' },
};

/** On macOS, modifiers come in VS Code's order, whatever the combination's: ⌃⇧⌥⌘. */
const MAC_ORDER = ['Ctrl', 'Shift', 'Alt', 'Mod', 'Cmd'];

/** The keys pressed on `platform`: `Cmd` only on macOS. */
const keysOn = (keys: Combo, platform: Platform): Combo =>
  platform === 'mac' ? keys : keys.filter((k) => k !== 'Cmd');

const KEY_LABELS: Record<string, string> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  Click: 'Click',
  MiddleClick: 'Middle-click',
  DoubleClick: 'Double-click',
  Drag: 'Drag',
};

/** A combination as people read it: "Ctrl+Shift+Tab" on Windows/Linux, "⌃⇧Tab" on macOS. */
export const formatShortcut = (keys: Combo, platform: Platform = currentPlatform()): string => {
  const on = keysOn(keys, platform);
  const ordered =
    platform === 'mac'
      ? [...MAC_ORDER.filter((m) => on.includes(m)), ...on.filter((k) => !MAC_ORDER.includes(k))]
      : on;
  const parts = ordered.map((k) => LABELS[platform][k] ?? KEY_LABELS[k] ?? k);
  // macOS writes modifier glyphs together with the key: ⌘K, ⇧Enter.
  return parts.join(platform === 'mac' ? '' : '+');
};

/** Every combination of a shortcut, formatted: "Ctrl+/ or ?". */
export const formatCombos = (
  combos: readonly Combo[],
  platform: Platform = currentPlatform(),
): string[] => combos.map((c) => formatShortcut(c, platform));

const ARIA_KEYS: Record<string, string> = {
  Ctrl: 'Control',
  Esc: 'Escape',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
};

const MOUSE = new Set(['Click', 'MiddleClick', 'DoubleClick', 'Drag']);

/** The `aria-keyshortcuts` value: "Control+N" (or "Meta+N" on macOS); alternatives space-separated. */
export const ariaKeyShortcuts = (
  combos: readonly Combo[],
  platform: Platform = currentPlatform(),
): string =>
  combos
    .filter((c) => !c.some((k) => MOUSE.has(k)))
    .map((c) =>
      keysOn(c, platform)
        .map((k) =>
          k === 'Mod'
            ? platform === 'mac'
              ? 'Meta'
              : 'Control'
            : k === 'Cmd'
              ? 'Meta'
              : (ARIA_KEYS[k] ?? k),
        )
        .join('+'),
    )
    .join(' ');

/** The physical keys (`KeyboardEvent.code`) of a key name, as on a US layout. */
const CODES: Record<string, readonly string[]> = {
  '/': ['Slash'],
  '\\': ['Backslash'],
  '[': ['BracketLeft'],
  ']': ['BracketRight'],
  '.': ['Period'],
  ',': ['Comma'],
  ';': ['Semicolon'],
  "'": ['Quote'],
  '`': ['Backquote'],
  '=': ['Equal'],
  '-': ['Minus'],
  Up: ['ArrowUp'],
  Down: ['ArrowDown'],
  Left: ['ArrowLeft'],
  Right: ['ArrowRight'],
  Enter: ['Enter', 'NumpadEnter'],
  Esc: ['Escape'],
  Space: ['Space'],
};

const codesOf = (key: Key): readonly string[] =>
  CODES[key] ??
  (/^[A-Z]$/.test(key) ? [`Key${key}`] : /^[0-9]$/.test(key) ? [`Digit${key}`] : [key]);

const MODIFIERS = new Set(['Mod', 'Cmd', 'Ctrl', 'Shift', 'Alt']);

/**
 * The Windows virtual-key codes (`KeyboardEvent.keyCode` in WebView2) of the
 * punctuation keys, named as on a US layout. On Windows VS Code matches these
 * keys by this code, not by place: on Czech, VK_OEM_2 (the US "/") is the ´
 * key, so commenting is Ctrl+´ there.
 */
const VK: Record<string, number> = {
  ';': 186,
  '=': 187,
  ',': 188,
  '-': 189,
  '.': 190,
  '/': 191,
  '`': 192,
  '[': 219,
  '\\': 220,
  ']': 221,
  "'": 222,
};

type Layout = ReadonlyMap<string, string>;

/**
 * How known Windows layouts name the keys of `VK` (VK_OEM_2, 4 and 6, from
 * Windows' own layout tables, kbd*.dll), and how to tell each layout from
 * `getLayoutMap()` (a code → character it types).
 */
const VK_LAYOUTS: readonly { is: (m: Layout) => boolean; keys: Record<string, string> }[] = [
  // Czech (QWERTZ and QWERTY): the ´ key, ú and ).
  { is: (m) => m.get('Digit2') === 'ě', keys: { '/': '´', '[': 'Ú', ']': ')' } },
  // Slovak: VK_OEM_2 is the = key there, not ´ as on Czech.
  { is: (m) => m.get('Digit2') === 'ľ', keys: { '/': '=', '[': 'Ú', ']': 'Ä' } },
  // German and Austrian.
  {
    is: (m) => m.get('Backslash') === '#' && m.get('Semicolon') === 'ö',
    keys: { '/': '#', '[': 'ß', ']': '´' },
  },
  // French AZERTY (not Belgian, whose bottom row ends in =).
  {
    is: (m) => m.get('Digit2') === 'é' && m.get('Slash') === '!',
    keys: { '/': ':', '[': ')', ']': '^' },
  },
  // Swiss German and Swiss French.
  {
    is: (m) => m.get('Backquote') === '§' && m.get('Minus') === "'",
    keys: { '/': '§', '[': "'", ']': '^' },
  },
  // Spanish (Spain; not Latin American).
  {
    is: (m) => m.get('Semicolon') === 'ñ' && m.get('Backslash') === 'ç',
    keys: { '/': 'Ç', '[': "'", ']': '¡' },
  },
  // Italian.
  {
    is: (m) => m.get('Semicolon') === 'ò' && m.get('Backslash') === 'ù',
    keys: { '/': 'Ù', '[': "'", ']': 'Ì' },
  },
];

/** A layout's fingerprint: what it types on a few keys that differ between layouts. */
const fingerprint = (m: Layout): string =>
  JSON.stringify(
    ['Digit2', 'KeyY', 'Slash', 'Backquote', 'Minus', 'Semicolon', 'BracketLeft'].map(
      (c) => m.get(c) ?? '',
    ),
  );

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const readJson = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown;
  } catch {
    return null;
  }
};

const writeJson = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembering it only costs the help a less exact name.
  }
};

/**
 * Where the user pressed each key of `VK` (its code, and what it typed), for
 * each layout (by `fingerprint`), in `localStorage`.
 */
const PLACES_KEY = 'threadgarden.shortcuts.vk-places';

type Place = { code: string; key: string };

/** The places kept for a layout; nothing that isn't one. */
const placesOf = (print: string): Record<string, Place> => {
  const all = readJson(PLACES_KEY);
  const mine = isObject(all) ? all[print] : undefined;
  if (!isObject(mine)) return {};
  return Object.fromEntries(
    Object.entries(mine).filter(
      (e): e is [string, Place] =>
        isObject(e[1]) && typeof e[1].code === 'string' && typeof e[1].key === 'string',
    ),
  );
};

/**
 * Remembers the physical key a press of a `VK` key came from, under the
 * layout in use, so the help can name it as this keyboard does (Ctrl+´ on a
 * layout it doesn't know that puts VK_OEM_2 there). With no layout to tell
 * layouts apart, nothing is kept.
 */
export const rememberKeyPlace = (e: KeyboardEvent, layout: Layout | null): void => {
  const name = Object.keys(VK).find((k) => VK[k] === e.keyCode);
  if (!name || !e.code || !layout) return;
  const print = fingerprint(layout);
  const all = readJson(PLACES_KEY);
  writeJson(PLACES_KEY, {
    ...(isObject(all) ? all : {}),
    [print]: { ...placesOf(print), [name]: { code: e.code, key: e.key } },
  });
};

/** The last keyboard layout read (`readLayout`), so the help names keys at once on the next start. */
const LAYOUT_KEY = 'threadgarden.shortcuts.layout';

export const cachedLayout = (): Layout | null => {
  const entries = readJson(LAYOUT_KEY);
  if (!Array.isArray(entries)) return null;
  const pairs = entries.filter(
    (p): p is [string, string] =>
      Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string',
  );
  return new Map(pairs);
};

type LayoutNavigator = { keyboard?: { getLayoutMap?: () => Promise<Layout> } };

/** The keyboard layout (`navigator.keyboard.getLayoutMap()`), kept for `cachedLayout`; null where the webview can't tell. */
export const readLayout = async (): Promise<Layout | null> => {
  try {
    const nav = typeof navigator === 'undefined' ? undefined : (navigator as LayoutNavigator);
    const map = await nav?.keyboard?.getLayoutMap?.();
    if (!map) return null;
    const copy = new Map(map);
    writeJson(LAYOUT_KEY, [...copy]);
    return copy;
  } catch {
    return null;
  }
};

/** A key name from one visible character, upper case where that stays one character. */
const single = (s: string | undefined): string | undefined => {
  if (!s || !/^[\p{L}\p{N}\p{P}\p{S}]$/u.test(s)) return undefined;
  const upper = s.toUpperCase();
  return [...upper].length === 1 ? upper : s;
};

/**
 * A `VK` key's name on Windows, as VS Code shows it: the known layout's name;
 * else where it was pressed on this layout (named by the layout, or by what
 * it typed); else what the layout types on its US place, right wherever the
 * layout's virtual keys follow the US places; else the US name.
 */
const vkLabel = (key: Key, layout: Layout | null): string => {
  if (!layout) return key;
  const known = VK_LAYOUTS.find((l) => l.is(layout))?.keys[key];
  if (known) return known;
  const place = placesOf(fingerprint(layout))[key];
  const pressed = place && (single(layout.get(place.code)) ?? single(place.key));
  return pressed ?? single(layout.get(codesOf(key)[0]!)) ?? key;
};

/**
 * A combination of physical keys as the keyboard layout names them: on a
 * Czech layout, the editor's Ctrl+/ is Ctrl+- (the key that types "-" there).
 * On Windows a punctuation key goes by its virtual-key code instead
 * (`vkLabel`): Ctrl+´ on Czech. `layout`: `navigator.keyboard.getLayoutMap()`'s
 * code → character (null: unknown, as in WebKit; the US names stay).
 */
export const onLayout = (
  combo: Combo,
  layout: ReadonlyMap<string, string> | null,
  windows: boolean = onWindows(),
): Combo =>
  combo.map((k) => {
    if (MODIFIERS.has(k) || MOUSE.has(k)) return k;
    if (windows && k in VK) return vkLabel(k, layout);
    return single(layout?.get(codesOf(k)[0]!)) ?? k;
  });

/**
 * Whether a key press is the combination. By physical key (`event.code`, as
 * VS Code matches on macOS and Linux): Ctrl+/ is the key right of the full
 * stop on any layout. On Windows, as VS Code there, a punctuation key goes by
 * its virtual-key code (`VK`) and never with Alt, which AltGr sends. The
 * modifiers must be exactly the combination's (`Mod` is Ctrl, or ⌘ on macOS;
 * `Ctrl` is the Control key). A mouse gesture never matches.
 */
export const matchesCombo = (
  e: KeyboardEvent,
  combo: Combo,
  platform: Platform = currentPlatform(),
  windows: boolean = onWindows(),
): boolean => {
  if (combo.some((k) => MOUSE.has(k))) return false;
  const key = combo.find((k) => !MODIFIERS.has(k));
  if (key === undefined) return false;
  const vk = windows && key in VK;
  if (vk ? e.keyCode !== VK[key] || e.altKey : !codesOf(key).includes(e.code)) return false;
  const mac = platform === 'mac';
  const ctrl = combo.includes('Ctrl') || (!mac && combo.includes('Mod'));
  const meta = mac && (combo.includes('Mod') || combo.includes('Cmd'));
  return (
    e.ctrlKey === ctrl &&
    e.metaKey === meta &&
    e.shiftKey === combo.includes('Shift') &&
    e.altKey === combo.includes('Alt')
  );
};
