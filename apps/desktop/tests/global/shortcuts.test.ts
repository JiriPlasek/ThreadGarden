import { describe, expect, it } from 'vitest';
import {
  SHORTCUT_GROUPS,
  SHORTCUTS,
  ariaKeyShortcuts,
  cachedLayout,
  combosFor,
  detectPlatform,
  formatShortcut,
  matchesCombo,
  onLayout,
  readLayout,
  rememberKeyPlace,
  shortcut,
  shortcutsFor,
} from '../../src/lib/shortcuts';

describe('shortcut formatting', () => {
  it('uses Ctrl and + on Windows and Linux', () => {
    expect(formatShortcut(['Mod', 'K'], 'other')).toBe('Ctrl+K');
    expect(formatShortcut(['Ctrl', 'Shift', 'Tab'], 'other')).toBe('Ctrl+Shift+Tab');
    expect(formatShortcut(['Mod', 'Enter'], 'other')).toBe('Ctrl+Enter');
    expect(formatShortcut(['Esc'], 'other')).toBe('Esc');
    expect(formatShortcut(['Up'], 'other')).toBe('↑');
    expect(formatShortcut(['MiddleClick'], 'other')).toBe('Middle-click');
  });

  it('uses the macOS modifier glyphs, written together', () => {
    expect(formatShortcut(['Mod', 'K'], 'mac')).toBe('⌘K');
    expect(formatShortcut(['Ctrl', 'Shift', 'Tab'], 'mac')).toBe('⌃⇧Tab');
    expect(formatShortcut(['Mod', 'Enter'], 'mac')).toBe('⌘Enter');
    expect(formatShortcut(['Shift', 'Enter'], 'mac')).toBe('⇧Enter');
    expect(formatShortcut(['Esc'], 'mac')).toBe('Esc');
    // In VS Code's order: ⌃⇧⌥⌘.
    expect(formatShortcut(['Mod', 'Shift', 'E'], 'mac')).toBe('⇧⌘E');
    expect(formatShortcut(['Mod', 'Alt', 'F'], 'mac')).toBe('⌥⌘F');
  });

  it('names keys for aria-keyshortcuts per platform', () => {
    expect(ariaKeyShortcuts([['Mod', 'N']], 'other')).toBe('Control+N');
    expect(ariaKeyShortcuts([['Mod', 'N']], 'mac')).toBe('Meta+N');
    expect(ariaKeyShortcuts([['Esc']], 'other')).toBe('Escape');
    expect(ariaKeyShortcuts([['Mod', '/'], ['?']], 'other')).toBe('Control+/ ?');
    // Cmd is ⌘ on macOS and isn't pressed elsewhere.
    expect(ariaKeyShortcuts([['Cmd', 'Alt', 'K']], 'mac')).toBe('Meta+Alt+K');
    expect(ariaKeyShortcuts([['Cmd', 'Alt', 'K']], 'other')).toBe('Alt+K');
    expect(formatShortcut(['Cmd', 'Alt', 'K'], 'mac')).toBe('⌥⌘K');
    expect(formatShortcut(['Cmd', 'Alt', 'K'], 'other')).toBe('Alt+K');
    // Mouse gestures have no key name.
    expect(ariaKeyShortcuts([['MiddleClick']], 'other')).toBe('');
  });

  it('detects macOS from userAgentData or navigator.platform', () => {
    expect(detectPlatform({ platform: 'MacIntel' })).toBe('mac');
    expect(detectPlatform({ platform: '', userAgentData: { platform: 'macOS' } })).toBe('mac');
    expect(detectPlatform({ platform: 'Win32' })).toBe('other');
    expect(detectPlatform({ platform: 'Linux x86_64' })).toBe('other');
    expect(detectPlatform(undefined)).toBe('other');
  });
});

describe('shortcut list', () => {
  it('has every group, each entry in a known group with a unique id', () => {
    expect(SHORTCUT_GROUPS).toEqual([
      'Global',
      'Tabs',
      'Chat list',
      'Composer',
      'Pickers',
      'Files',
      'Git',
      'Editor',
      'Interface',
    ]);
    const ids = SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of SHORTCUTS) {
      expect(SHORTCUT_GROUPS).toContain(s.group);
      expect(s.combos.length).toBeGreaterThan(0);
    }
    for (const g of SHORTCUT_GROUPS) expect(SHORTCUTS.some((s) => s.group === g)).toBe(true);
  });

  it('has the Files panel beside Activity, and the file keys', () => {
    const keys = (id: string) =>
      SHORTCUTS.find((s) => s.id === id)?.combos.map((c) => formatShortcut(c, 'other'));
    expect(keys('activity-toggle')).toEqual(['Ctrl+.']);
    expect(keys('files-toggle')).toEqual(['Ctrl+Shift+E']);
    expect(keys('file-save')).toEqual(['Ctrl+S']);
    expect(keys('file-format')).toEqual(['Shift+Alt+F']);
    // Ctrl+K, then S (VS Code's "save without formatting").
    expect(keys('file-save-unformatted')).toEqual(['Ctrl+K']);
    expect(keys('file-search')).toEqual(['Ctrl+F']);
    expect(keys('file-goto-line')).toEqual(['Ctrl+G']);
    expect(keys('quick-open')).toEqual(['Ctrl+P']);
    expect(SHORTCUTS.find((s) => s.id === 'files-toggle')?.group).toBe('Interface');
  });

  it('lists the composer keys that match the "Enter sends" setting', () => {
    const send = (enterToSend: boolean) =>
      shortcutsFor({ enterToSend })
        .filter((s) => s.id.startsWith('composer-send'))
        .map((s) => s.combos.map((c) => formatShortcut(c, 'other')));
    expect(send(true)).toEqual([['Enter']]);
    expect(send(false)).toEqual([['Ctrl+Enter']]);
    const newline = (enterToSend: boolean) =>
      shortcutsFor({ enterToSend })
        .filter((s) => s.id.startsWith('composer-newline'))
        .map((s) => s.combos.map((c) => formatShortcut(c, 'other')));
    expect(newline(true)).toEqual([['Shift+Enter']]);
    expect(newline(false)).toEqual([['Enter', 'Shift+Enter']]);
  });

  it('includes the interface size keys', () => {
    const iface = SHORTCUTS.filter((s) => s.group === 'Interface').flatMap((s) =>
      s.combos.map((c) => formatShortcut(c, 'other')),
    );
    expect(iface).toEqual(expect.arrayContaining(['Ctrl+=', 'Ctrl++', 'Ctrl+-', 'Ctrl+0']));
  });

  it('includes the Activity panel toggle', () => {
    const s = SHORTCUTS.find((x) => x.id === 'activity-toggle');
    expect(s?.combos.map((c) => formatShortcut(c, 'other'))).toEqual(['Ctrl+.']);
    expect(s?.combos.map((c) => formatShortcut(c, 'mac'))).toEqual(['⌘.']);
  });

  it('includes the bucket keys and multi-select gestures of the chat list (v1.2 §3)', () => {
    const list = SHORTCUTS.filter((s) => s.group === 'Chat list');
    const keys = (id: string) =>
      list.find((s) => s.id === id)?.combos.map((c) => formatShortcut(c, 'other'));
    expect(keys('list-archive')).toEqual(['E']);
    expect(keys('list-hold')).toEqual(['H']);
    expect(keys('list-activate')).toEqual(['A']);
    expect(keys('list-select-toggle')).toEqual(['Ctrl+Click']);
    expect(keys('list-select-range')).toEqual(['Shift+Click']);
    expect(keys('list-select-section')).toEqual(['Ctrl+A']);
    expect(keys('list-select-cursor')).toEqual(['Shift+Space']);
    expect(keys('list-select-clear')).toEqual(['Esc']);
    expect(formatShortcut(['Mod', 'Click'], 'mac')).toBe('⌘Click');
    // Clicks are not keys.
    expect(ariaKeyShortcuts([['Mod', 'Click']], 'other')).toBe('');
  });
});

describe('editor keys (VS Code)', () => {
  const keys = (id: string, platform: 'mac' | 'other') =>
    combosFor(shortcut(id), platform).map((c) => formatShortcut(c, platform));

  it("lists VS Code's keys, with macOS's own where VS Code has them", () => {
    const table: [string, string[], string[]][] = [
      ['editor-comment', ['Ctrl+/'], ['⌘/']],
      ['editor-block-comment', ['Shift+Alt+A'], ['⇧⌥A']],
      ['editor-move-line', ['Alt+↑', 'Alt+↓'], ['⌥↑', '⌥↓']],
      ['editor-copy-line', ['Shift+Alt+↑', 'Shift+Alt+↓'], ['⇧⌥↑', '⇧⌥↓']],
      ['editor-delete-line', ['Ctrl+Shift+K'], ['⇧⌘K']],
      ['editor-insert-line', ['Ctrl+Enter', 'Ctrl+Shift+Enter'], ['⌘Enter', '⇧⌘Enter']],
      ['editor-next-match', ['Ctrl+D'], ['⌘D']],
      ['editor-all-matches', ['Ctrl+Shift+L'], ['⇧⌘L']],
      ['editor-add-cursor', ['Ctrl+Alt+↑', 'Ctrl+Alt+↓'], ['⌥⌘↑', '⌥⌘↓']],
      ['editor-add-cursor-click', ['Alt+Click'], ['⌥Click']],
      ['editor-indent', ['Ctrl+]', 'Ctrl+['], ['⌘]', '⌘[']],
      ['file-search', ['Ctrl+F'], ['⌘F']],
      ['editor-replace', ['Ctrl+H'], ['⌥⌘F']],
      ['file-goto-line', ['Ctrl+G'], ['⌃G']],
      ['editor-fold', ['Ctrl+Shift+[', 'Ctrl+Shift+]'], ['⌥⌘[', '⌥⌘]']],
    ];
    for (const [id, other, mac] of table) {
      expect(shortcut(id).group, id).toBe('Editor');
      expect(keys(id, 'other'), id).toEqual(other);
      expect(keys(id, 'mac'), id).toEqual(mac);
    }
  });

  it('a macOS list matches the other one combo for combo', () => {
    for (const s of SHORTCUTS) {
      if (s.mac) expect(s.mac.length, s.id).toBe(s.combos.length);
    }
  });

  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

  it('matches physical keys, whatever the layout types there', () => {
    // Ctrl+/ on a German layout: the key right of the full stop types "-".
    expect(
      matchesCombo(key({ code: 'Slash', key: '-', ctrlKey: true }), ['Mod', '/'], 'other'),
    ).toBe(true);
    // Ctrl+Shift+7 types "/" there, but is another key.
    expect(
      matchesCombo(
        key({ code: 'Digit7', key: '/', ctrlKey: true, shiftKey: true }),
        ['Mod', '/'],
        'other',
      ),
    ).toBe(false);
    expect(matchesCombo(key({ code: 'KeyP', key: 'p', metaKey: true }), ['Mod', 'P'], 'mac')).toBe(
      true,
    );
    expect(matchesCombo(key({ code: 'KeyP', key: 'p', ctrlKey: true }), ['Mod', 'P'], 'mac')).toBe(
      false,
    );
    expect(matchesCombo(key({ code: 'KeyG', key: 'g', ctrlKey: true }), ['Ctrl', 'G'], 'mac')).toBe(
      true,
    );
    expect(
      matchesCombo(
        key({ code: 'ArrowUp', key: 'ArrowUp', altKey: true, shiftKey: true }),
        ['Shift', 'Alt', 'Up'],
        'other',
      ),
    ).toBe(true);
    expect(
      matchesCombo(
        key({ code: 'NumpadEnter', key: 'Enter', ctrlKey: true }),
        ['Mod', 'Enter'],
        'other',
      ),
    ).toBe(true);
  });

  it('needs exactly the combination: no extra modifier', () => {
    const e = key({ code: 'KeyD', key: 'D', ctrlKey: true, shiftKey: true });
    expect(matchesCombo(e, ['Mod', 'D'], 'other')).toBe(false);
    expect(
      matchesCombo(
        key({ code: 'KeyD', key: 'd', ctrlKey: true, metaKey: true }),
        ['Mod', 'D'],
        'other',
      ),
    ).toBe(false);
    // Clicks are never keys.
    expect(matchesCombo(key({ code: 'AltLeft', altKey: true }), ['Alt', 'Click'], 'other')).toBe(
      false,
    );
  });
});

describe('editor keys on the keyboard layout', () => {
  // A Czech layout: the keys of US / [ ] type - ú ), and the letters stay.
  const czech = new Map([
    ['Slash', '-'],
    ['BracketLeft', 'ú'],
    ['BracketRight', ')'],
    ['KeyA', 'a'],
  ]);

  it('names a physical key by what the layout types on it', () => {
    expect(formatShortcut(onLayout(['Mod', '/'], czech), 'other')).toBe('Ctrl+-');
    expect(formatShortcut(onLayout(['Mod', '['], czech), 'other')).toBe('Ctrl+Ú');
    expect(formatShortcut(onLayout(['Shift', 'Alt', 'A'], czech), 'other')).toBe('Shift+Alt+A');
    // Keys the layout doesn't change, and no layout known.
    expect(onLayout(['Alt', 'Up'], czech)).toEqual(['Alt', 'Up']);
    expect(onLayout(['Mod', '/'], null)).toEqual(['Mod', '/']);
  });
});

describe("editor keys on Windows (VS Code's virtual-key rule)", () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);
  const COMMENT = ['Mod', '/'] as const;

  it('matches a punctuation key by its virtual-key code, not its place', () => {
    // Czech: VK_OEM_2 (191) is the ´ key, which a US layout calls =.
    const czechAcute = key({ code: 'Equal', key: 'Dead', keyCode: 191, ctrlKey: true });
    expect(matchesCombo(czechAcute, COMMENT, 'other', true)).toBe(true);
    expect(matchesCombo(czechAcute, COMMENT, 'other', false)).toBe(false);
    // Czech: the key a US layout calls / types "-" (VK_OEM_MINUS, 189).
    const czechMinus = key({ code: 'Slash', key: '-', keyCode: 189, ctrlKey: true });
    expect(matchesCombo(czechMinus, COMMENT, 'other', true)).toBe(false);
    expect(matchesCombo(czechMinus, COMMENT, 'other', false)).toBe(true);
    // US.
    const us = key({ code: 'Slash', key: '/', keyCode: 191, ctrlKey: true });
    expect(matchesCombo(us, COMMENT, 'other', true)).toBe(true);
    // Letters stay on their place.
    const d = key({ code: 'KeyD', key: 'd', keyCode: 68, ctrlKey: true });
    expect(matchesCombo(d, ['Mod', 'D'], 'other', true)).toBe(true);
  });

  it('never matches with Alt: AltGr (Ctrl+Alt) types its character', () => {
    for (const [code, keyCode] of [
      ['Equal', 191],
      ['BracketLeft', 219],
      ['BracketRight', 221],
    ] as const) {
      const altGr = key({ code, key: 'x', keyCode, ctrlKey: true, altKey: true });
      expect(matchesCombo(altGr, COMMENT, 'other', true)).toBe(false);
      expect(matchesCombo(altGr, ['Mod', '['], 'other', true)).toBe(false);
      expect(matchesCombo(altGr, ['Mod', ']'], 'other', true)).toBe(false);
    }
  });

  it('names the key as VS Code does: by the layout, else as on a US layout', () => {
    const czech = new Map([
      ['Digit2', 'ě'],
      ['Equal', '´'],
      ['Slash', '-'],
      ['BracketLeft', 'ú'],
      ['BracketRight', ')'],
    ]);
    const german = new Map([
      ['Backslash', '#'],
      ['BracketLeft', 'ü'],
      ['Minus', 'ß'],
      ['Equal', '´'],
      ['Semicolon', 'ö'],
    ]);
    const label = (combo: readonly string[], layout: Map<string, string> | null) =>
      formatShortcut(onLayout(combo, layout, true), 'other');
    expect(label(COMMENT, czech)).toBe('Ctrl+´');
    expect(label(['Mod', '['], czech)).toBe('Ctrl+Ú');
    expect(label(['Mod', ']'], czech)).toBe('Ctrl+)');
    expect(label(COMMENT, german)).toBe('Ctrl+#');
    expect(label(['Mod', '['], german)).toBe('Ctrl+ß');
    expect(label(['Mod', ']'], german)).toBe('Ctrl+´');
    // A layout it doesn't know: what it types on the key's place, as before.
    // None at all: the US names.
    expect(label(COMMENT, new Map([['Slash', '-']]))).toBe('Ctrl+-');
    expect(label(COMMENT, new Map([['Slash', 'ø']]))).toBe('Ctrl+Ø');
    expect(label(COMMENT, null)).toBe('Ctrl+/');
    // Letters as the layout types them.
    expect(label(['Shift', 'Alt', 'A'], czech)).toBe('Shift+Alt+A');
  });

  it("knows the other layouts' keys from Windows' layout tables", () => {
    const table: [string, Map<string, string>, string, string, string][] = [
      ['Slovak', new Map([['Digit2', 'ľ']]), '=', 'Ú', 'Ä'],
      [
        'French',
        new Map([
          ['Digit2', 'é'],
          ['Slash', '!'],
        ]),
        ':',
        ')',
        '^',
      ],
      [
        'Swiss German',
        new Map([
          ['Backquote', '§'],
          ['Minus', "'"],
          ['BracketLeft', 'ü'],
        ]),
        '§',
        "'",
        '^',
      ],
      [
        'Swiss French',
        new Map([
          ['Backquote', '§'],
          ['Minus', "'"],
          ['BracketLeft', 'è'],
        ]),
        '§',
        "'",
        '^',
      ],
      [
        'Spanish',
        new Map([
          ['Semicolon', 'ñ'],
          ['Backslash', 'ç'],
        ]),
        'Ç',
        "'",
        '¡',
      ],
      [
        'Italian',
        new Map([
          ['Semicolon', 'ò'],
          ['Backslash', 'ù'],
        ]),
        'Ù',
        "'",
        'Ì',
      ],
    ];
    for (const [name, layout, comment, outdent, indent] of table) {
      const label = (k: string) => formatShortcut(onLayout(['Mod', k], layout, true), 'other');
      expect([label('/'), label('['), label(']')], name).toEqual([
        `Ctrl+${comment}`,
        `Ctrl+${outdent}`,
        `Ctrl+${indent}`,
      ]);
    }
  });

  // An unknown layout that puts VK_OEM_2 on the US = key, and a US one.
  const unknown = new Map([
    ['Digit2', '2'],
    ['Equal', '´'],
    ['Slash', '-'],
  ]);
  const us = new Map([
    ['Digit2', '2'],
    ['KeyY', 'y'],
    ['Equal', '='],
    ['Slash', '/'],
  ]);
  const czech = new Map([
    ['Digit2', 'ě'],
    ['KeyY', 'z'],
    ['Equal', '´'],
    ['Slash', '-'],
  ]);
  const label = (layout: Map<string, string> | null) =>
    formatShortcut(onLayout(COMMENT, layout, true), 'other');

  it('names a key pressed once by the place it was pressed at, on that layout only', () => {
    const acute = key({ code: 'Equal', key: 'Dead', keyCode: 191, ctrlKey: true });
    rememberKeyPlace(acute, unknown);
    expect(label(unknown)).toBe('Ctrl+´');
    // Switched to US: the place is another layout's.
    expect(label(us)).toBe('Ctrl+/');
    // No layout to tell: no place either.
    expect(label(null)).toBe('Ctrl+/');
    // What it typed, where the layout doesn't name the place.
    rememberKeyPlace(key({ code: 'Equal', key: '´', keyCode: 191, ctrlKey: true }), new Map());
    expect(label(new Map())).toBe('Ctrl+´');
  });

  it('a key pressed on Czech then on US is named for the layout in use', () => {
    rememberKeyPlace(key({ code: 'Equal', key: 'Dead', keyCode: 191, ctrlKey: true }), czech);
    expect(label(us)).toBe('Ctrl+/');
    rememberKeyPlace(key({ code: 'Slash', key: '/', keyCode: 191, ctrlKey: true }), us);
    expect(label(czech)).toBe('Ctrl+´');
    expect(label(us)).toBe('Ctrl+/');
    // Without a layout no place is kept.
    localStorage.clear();
    rememberKeyPlace(key({ code: 'Equal', key: '´', keyCode: 191, ctrlKey: true }), null);
    expect(label(new Map())).toBe('Ctrl+/');
  });

  it('a broken memory of places is no memory', () => {
    for (const stored of ['null', '[1]', '"x"', '7', '{"/": null}', '{"/": {"code": 7}}', '{']) {
      localStorage.setItem('threadgarden.shortcuts.vk-places', stored);
      expect(label(czech), stored).toBe('Ctrl+´');
      expect(label(null), stored).toBe('Ctrl+/');
      rememberKeyPlace(key({ code: 'Equal', key: '´', keyCode: 191, ctrlKey: true }), unknown);
      expect(label(unknown), stored).toBe('Ctrl+´');
    }
  });

  it('remembers the last layout read, for the next start', async () => {
    expect(cachedLayout()).toBeNull();
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: { getLayoutMap: () => Promise.resolve(czech) },
    });
    try {
      expect(await readLayout()).toEqual(czech);
      expect(cachedLayout()).toEqual(czech);
    } finally {
      Reflect.deleteProperty(navigator, 'keyboard');
    }
    expect(await readLayout()).toBeNull();
    localStorage.setItem('threadgarden.shortcuts.layout', 'null');
    expect(cachedLayout()).toBeNull();
  });
});
