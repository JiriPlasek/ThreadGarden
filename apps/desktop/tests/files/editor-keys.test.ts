import { foldedRanges } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import KeyboardShortcutsDialog from '../../src/lib/components/KeyboardShortcutsDialog.svelte';
import AppShell from '../../src/lib/components/layout/AppShell.svelte';
import { withoutVsCodeKeys } from '../../src/lib/editor/vscode-keys';
import {
  SHORTCUTS,
  combosFor,
  formatShortcut,
  onLayout,
  type Combo,
  type Platform,
} from '../../src/lib/shortcuts';
import { setup } from '../layout/harness';
import { mountEditor, type Mods } from './real-editor';

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const CTRL: Mods = { ctrl: true };
const TS = 'const a = 1;\nconst b = a;\n';

describe("the editor's VS Code keys", () => {
  it('Ctrl+/ comments and uncomments the line, in the language of the file', async () => {
    const ts = await mountEditor(TS, { cursor: 0 });
    expect(ts.press('Slash', CTRL).defaultPrevented).toBe(true);
    expect(ts.text()).toBe('// const a = 1;\nconst b = a;\n');
    ts.press('Slash', CTRL);
    expect(ts.text()).toBe(TS);

    const py = await mountEditor('x = 1\n', { path: 'main.py', cursor: 0 });
    py.press('Slash', CTRL);
    expect(py.text()).toBe('# x = 1\n');
  });

  it('Shift+Alt+A comments the selection as a block', async () => {
    const e = await mountEditor(TS, { anchor: 6, cursor: 11 });
    e.press('KeyA', { shift: true, alt: true });
    expect(e.text()).toBe('const /* a = 1 */;\nconst b = a;\n');
  });

  it('Alt+↑/↓ moves the line, Shift+Alt+↑/↓ copies it', async () => {
    const e = await mountEditor('one\ntwo\nthree', { cursor: 0 });
    e.press('ArrowDown', { alt: true });
    expect(e.text()).toBe('two\none\nthree');
    e.press('ArrowUp', { alt: true });
    expect(e.text()).toBe('one\ntwo\nthree');
    e.press('ArrowDown', { shift: true, alt: true });
    expect(e.text()).toBe('one\none\ntwo\nthree');
    e.press('ArrowUp', { shift: true, alt: true });
    expect(e.text()).toBe('one\none\none\ntwo\nthree');
  });

  it('Ctrl+Shift+K deletes the line', async () => {
    const e = await mountEditor('one\ntwo\nthree', { cursor: 5 });
    e.press('KeyK', { ctrl: true, shift: true });
    expect(e.text()).toBe('one\nthree');
  });

  it('Ctrl+Enter starts a line below, Ctrl+Shift+Enter one above, indented alike', async () => {
    const e = await mountEditor('if (a) {\n  go();\n}', { cursor: 12 });
    e.press('Enter', CTRL);
    expect(e.text()).toBe('if (a) {\n  go();\n  \n}');
    expect(e.ranges()).toEqual([[19, 19]]);
    e.press('Enter', { ctrl: true, shift: true });
    expect(e.text()).toBe('if (a) {\n  go();\n  \n  \n}');
    expect(e.ranges()).toEqual([[19, 19]]);
  });

  it('Ctrl+D selects the word, then adds its next match', async () => {
    const e = await mountEditor(TS, { cursor: 6 });
    e.press('KeyD', CTRL);
    expect(e.ranges()).toEqual([[6, 7]]);
    e.press('KeyD', CTRL);
    expect(e.ranges()).toEqual([
      [6, 7],
      [23, 24],
    ]);
  });

  it('Ctrl+Shift+L selects every match of the selection, or of the word under the cursor', async () => {
    const e = await mountEditor(TS, { cursor: 2 });
    e.press('KeyL', { ctrl: true, shift: true });
    expect(e.ranges()).toEqual([
      [0, 5],
      [13, 18],
    ]);
  });

  it('Alt+click adds a cursor (Ctrl+click does not)', async () => {
    const e = await mountEditor(TS);
    const adds = e.view.state.facet(EditorView.clickAddsSelectionRange);
    const click = (init: MouseEventInit) => adds.some((f) => f(new MouseEvent('mousedown', init)));
    expect(click({ altKey: true })).toBe(true);
    expect(click({ ctrlKey: true })).toBe(false);
  });

  it('Ctrl+Alt+↑/↓ is taken by the editor (adds a cursor)', async () => {
    const e = await mountEditor('one\ntwo\nthree', { cursor: 5 });
    expect(e.press('ArrowDown', { ctrl: true, alt: true }).defaultPrevented).toBe(true);
    expect(e.press('ArrowUp', { ctrl: true, alt: true }).defaultPrevented).toBe(true);
  });

  it('Ctrl+] indents and Ctrl+[ outdents', async () => {
    const e = await mountEditor('a\n', { cursor: 0 });
    e.press('BracketRight', CTRL);
    expect(e.text()).toBe('  a\n');
    e.press('BracketLeft', CTRL);
    expect(e.text()).toBe('a\n');
  });

  it('Ctrl+F finds, Ctrl+H replaces (focus in the replace field), Ctrl+G goes to a line', async () => {
    const e = await mountEditor(TS, { cursor: 0 });
    e.press('KeyF', CTRL);
    expect(e.parent.querySelector('.cm-search input[name="search"]')).toBeTruthy();

    const r = await mountEditor(TS, { cursor: 0 });
    r.press('KeyH', CTRL);
    await waitFor(() => expect(document.activeElement?.getAttribute('name')).toBe('replace'));
    expect(r.parent.contains(document.activeElement)).toBe(true);

    const g = await mountEditor(TS, { cursor: 0 });
    g.press('KeyG', CTRL);
    expect(g.parent.querySelector('.cm-goto-line')).toBeTruthy();
  });

  it('Ctrl+Shift+[ folds the block at the cursor, Ctrl+Shift+] unfolds it', async () => {
    const e = await mountEditor('function f() {\n  return 1;\n}\n', { path: 'a.js', cursor: 3 });
    e.press('BracketLeft', { ctrl: true, shift: true });
    expect(foldedRanges(e.state()).size).toBe(1);
    e.press('BracketRight', { ctrl: true, shift: true });
    expect(foldedRanges(e.state()).size).toBe(0);
  });

  it('matches the physical key, not what the layout types', async () => {
    // German: the key right of the full stop types "-"; Ctrl+Shift+7 types "/".
    const e = await mountEditor(TS, { cursor: 0 });
    e.press('Slash', CTRL, '-');
    expect(e.text()).toBe('// const a = 1;\nconst b = a;\n');
    const other = e.press('Digit7', { ctrl: true, shift: true }, '/');
    expect(other.defaultPrevented).toBe(false);
    expect(e.text()).toBe('// const a = 1;\nconst b = a;\n');
  });

  it('AltGr (Ctrl+Alt on Windows) types its character and runs nothing', async () => {
    // Czech and Polish: AltGr+K types "ł", AltGr+Q "\", AltGr+F "[", AltGr+G "]".
    const ALTGR: Mods = { ctrl: true, alt: true };
    const NESTED = 'function f() {\n  if (x) {\n    y();\n  }\n}\n';
    const e = await mountEditor(NESTED, { cursor: 0 });
    for (const [code, key] of [
      ['KeyK', 'ł'],
      ['KeyQ', '\\'],
      ['KeyF', '['],
      ['KeyG', ']'],
      ['KeyV', '@'],
    ] as const) {
      expect(e.press(code, ALTGR, key).defaultPrevented, `AltGr+${code}`).toBe(false);
      expect(e.text()).toBe(NESTED);
      expect(foldedRanges(e.state()).size).toBe(0);
      expect(e.parent.querySelector('.cm-goto-line, .cm-search')).toBeNull();
    }
  });

  it('a read-only file keeps the keys to itself, and stays unchanged', async () => {
    const e = await mountEditor(TS, { readOnly: true, cursor: 0 });
    expect(e.press('Slash', CTRL).defaultPrevented).toBe(true);
    expect(e.press('KeyK', { ctrl: true, shift: true }).defaultPrevented).toBe(true);
    expect(e.text()).toBe(TS);
    // Plain text has no comments: Ctrl+/ still does nothing else there.
    const txt = await mountEditor('notes\n', { path: 'notes.txt', cursor: 0 });
    expect(txt.press('Slash', CTRL).defaultPrevented).toBe(true);
    expect(txt.text()).toBe('notes\n');
  });

  it("uses macOS's keys on a Mac", async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const e = await mountEditor(TS, { cursor: 0 });
    expect(e.press('Slash', CTRL).defaultPrevented).toBe(false);
    expect(e.text()).toBe(TS);
    e.press('Slash', { meta: true });
    expect(e.text()).toBe('// const a = 1;\nconst b = a;\n');
    e.press('KeyF', { meta: true, alt: true });
    await waitFor(() => expect(document.activeElement?.getAttribute('name')).toBe('replace'));
    const g = await mountEditor(TS, { cursor: 0 });
    g.press('KeyG', CTRL);
    expect(g.parent.querySelector('.cm-goto-line')).toBeTruthy();
  });
});

describe("VS Code's Windows rule: punctuation keys by virtual-key code", () => {
  const onWindows = () => vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  const COMMENTED = '// const a = 1;\nconst b = a;\n';

  it('Czech: Ctrl+´ (VK_OEM_2, the key a US layout calls =) comments the line', async () => {
    onWindows();
    for (const key of ['Dead', '´']) {
      const e = await mountEditor(TS, { cursor: 0 });
      expect(e.press('Equal', CTRL, key, 191).defaultPrevented, key).toBe(true);
      expect(e.text(), key).toBe(COMMENTED);
      document.body.innerHTML = '';
    }
  });

  it('US: Ctrl+/ still comments; German: Ctrl+# (also VK_OEM_2) comments', async () => {
    onWindows();
    const us = await mountEditor(TS, { cursor: 0 });
    us.press('Slash', CTRL, '/', 191);
    expect(us.text()).toBe(COMMENTED);
    const de = await mountEditor(TS, { cursor: 0 });
    de.press('Backslash', CTRL, '#', 191);
    expect(de.text()).toBe(COMMENTED);
  });

  it('Czech: the key a US layout calls / types "-" there, and is left to the interface size', async () => {
    onWindows();
    const env = await setup();
    render(AppShell, { context: env.context });
    const e = await mountEditor(TS, { cursor: 0 });
    e.press('Slash', CTRL, '-', 189);
    expect(e.text()).toBe(TS);
    await tick();
    expect(env.app.settings.scale).toBe(0.9);
  });

  it('Ctrl+] and Ctrl+[ go by VK_OEM_6 and VK_OEM_4 (Czech: the ) and ú keys)', async () => {
    onWindows();
    const e = await mountEditor('a\n', { cursor: 0 });
    e.press('BracketRight', CTRL, ')', 221);
    expect(e.text()).toBe('  a\n');
    e.press('BracketLeft', CTRL, 'ú', 219);
    expect(e.text()).toBe('a\n');
    // German: VK_OEM_6 is the ´ key, and the key a US layout calls ] is VK_OEM_PLUS.
    const de = await mountEditor(TS, { cursor: 0 });
    expect(de.press('BracketRight', { ctrl: true, shift: true }, '*', 187).defaultPrevented).toBe(
      false,
    );
  });

  it('AltGr (Ctrl+Alt) on these keys runs nothing, so it still types', async () => {
    onWindows();
    const ALTGR: Mods = { ctrl: true, alt: true };
    const e = await mountEditor(TS, { cursor: 0 });
    for (const [code, key, vk] of [
      ['Equal', '´', 191],
      ['Slash', '*', 189],
      ['BracketLeft', '÷', 219],
      ['BracketRight', '×', 221],
      ['Backslash', '¤', 220],
      ['KeyQ', '\\', 81],
      ['KeyF', '[', 70],
    ] as const) {
      expect(e.press(code, ALTGR, key, vk).defaultPrevented, `AltGr+${code}`).toBe(false);
      expect(e.press(code, { ...ALTGR, shift: true }, key, vk).defaultPrevented).toBe(false);
      expect(e.text()).toBe(TS);
    }
  });

  it('remembers where the key was pressed, under the layout in use, for the help', async () => {
    onWindows();
    // A layout the help doesn't know, with VK_OEM_2 on the US = key.
    const layout = new Map([
      ['Equal', '´'],
      ['Slash', '-'],
    ]);
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: { getLayoutMap: () => Promise.resolve(layout) },
    });
    try {
      const comment = () => formatShortcut(onLayout(['Mod', '/'], layout, true), 'other');
      expect(comment()).toBe('Ctrl+-');
      const e = await mountEditor(TS, { cursor: 0 });
      e.press('Equal', CTRL, 'Dead', 191);
      await waitFor(() => expect(comment()).toBe('Ctrl+´'));
    } finally {
      Reflect.deleteProperty(navigator, 'keyboard');
    }
  });

  it('letters keep their keys', async () => {
    onWindows();
    const e = await mountEditor('one\ntwo\n', { cursor: 0 });
    e.press('KeyK', { ctrl: true, shift: true });
    expect(e.text()).toBe('two\n');
  });

  it('Linux and macOS keep the physical key', async () => {
    for (const [platform, mods] of [
      ['Linux x86_64', CTRL],
      ['MacIntel', { meta: true }],
    ] as const) {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
      const e = await mountEditor(TS, { cursor: 0 });
      expect(e.press('Equal', mods, 'Dead', 191).defaultPrevented, platform).toBe(false);
      expect(e.text()).toBe(TS);
      e.press('Slash', mods, '-', 189);
      expect(e.text(), platform).toBe(COMMENTED);
      document.body.innerHTML = '';
    }
  });
});

/** A key press of a combination, on its first physical key. */
const pressOf = (combo: Combo, platform: Platform): { code: string; mods: Mods } => {
  const CODES: Record<string, string> = {
    '/': 'Slash',
    '[': 'BracketLeft',
    ']': 'BracketRight',
    Up: 'ArrowUp',
    Down: 'ArrowDown',
    Enter: 'Enter',
  };
  const key = combo.find((k) => !['Mod', 'Ctrl', 'Shift', 'Alt'].includes(k))!;
  const mac = platform === 'mac';
  return {
    code: CODES[key] ?? `Key${key}`,
    mods: {
      ctrl: combo.includes('Ctrl') || (!mac && combo.includes('Mod')),
      meta: mac && combo.includes('Mod'),
      shift: combo.includes('Shift'),
      alt: combo.includes('Alt'),
    },
  };
};

const MOUSE = ['Click', 'Drag'];
const editorCombos = (platform: Platform): Combo[] =>
  SHORTCUTS.filter((s) => s.group === 'Editor')
    .flatMap((s) => combosFor(s, platform))
    .filter((c) => !c.some((k) => MOUSE.includes(k)));

describe('no key does two things', () => {
  it('the editor takes every key it lists, so no app action runs on it', async () => {
    for (const [platform, name] of [
      ['other', 'Linux x86_64'],
      ['other', 'Win32'],
      ['mac', 'MacIntel'],
    ] as const) {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(name);
      for (const combo of editorCombos(platform)) {
        const e = await mountEditor(TS, { cursor: 0 });
        const { code, mods } = pressOf(combo, platform);
        expect(e.press(code, mods).defaultPrevented, `${name} ${combo.join('+')}`).toBe(true);
        document.body.innerHTML = '';
      }
    }
  });

  it('no editor key is Ctrl+Alt with a character off a Mac (AltGr types it), nor Alt+K', () => {
    const altGr = editorCombos('other').filter(
      (c) =>
        (c.includes('Ctrl') || c.includes('Mod')) &&
        c.includes('Alt') &&
        !c.includes('Up') &&
        !c.includes('Down'),
    );
    expect(altGr).toEqual([]);
    for (const platform of ['other', 'mac'] as const) {
      expect(editorCombos(platform).filter((c) => c.includes('Alt') && c.includes('K'))).toEqual(
        [],
      );
    }
  });

  it("CodeMirror's Ctrl+Alt+character bindings stay on the Mac only", () => {
    const run = () => true;
    const kept = withoutVsCodeKeys([
      { key: 'Mod-Alt-\\', run },
      { key: 'Ctrl-Alt-[', run },
      { key: 'Ctrl-Shift-[', mac: 'Cmd-Alt-[', run },
      { key: 'Mod-Alt-ArrowUp', run },
    ]);
    expect(kept.map((b) => [b.key, b.mac, b.win, b.linux])).toEqual([
      [undefined, 'Mod-Alt-\\', undefined, undefined],
      [undefined, 'Ctrl-Alt-[', undefined, undefined],
      ['Ctrl-Shift-[', 'Cmd-Alt-[', undefined, undefined],
      ['Mod-Alt-ArrowUp', undefined, undefined, undefined],
    ]);
  });

  it('on a Czech layout Ctrl+/ types "-", and the editor still takes it: the interface keeps its size', async () => {
    // The app's own keys go by the character (`event.key`), the editor's by the
    // key's place: named as a Czech layout types them, Ctrl+/ is Ctrl+-.
    const CZECH = new Map([
      ['Slash', '-'],
      ['BracketLeft', 'ú'],
      ['BracketRight', ')'],
      ['Backslash', '¨'],
      ['Period', '.'],
      ['Comma', ','],
      ['KeyK', 'k'],
    ]);
    const WINDOW = ['Global', 'Tabs', 'Files', 'Interface'];
    const same = (a: Combo, b: Combo) => a.length === b.length && a.every((k) => b.includes(k));
    const czech = editorCombos('other').map((c) => onLayout(c, CZECH));
    const shared = SHORTCUTS.filter((s) => WINDOW.includes(s.group))
      .filter((s) => s.combos.some((c) => czech.some((d) => same(c, d))))
      .map((s) => s.id);
    expect(shared).toEqual(['scale-down']);

    const env = await setup();
    render(AppShell, { context: env.context });
    const e = await mountEditor(TS, { cursor: 0 });
    e.press('Slash', CTRL, '-');
    expect(e.text()).toBe('// const a = 1;\nconst b = a;\n');
    await tick();
    expect(env.app.settings.scale).toBe(1);
    // Outside the editor it is still the interface's Ctrl+-.
    await fireEvent.keyDown(document.body, { key: '-', code: 'Slash', ctrlKey: true });
    expect(env.app.settings.scale).toBe(0.9);
  });

  it("the app's own keys pass through the editor (quick open, close, the tab switcher)", async () => {
    // Ctrl+K is the editor's own there (Ctrl+K S, `save-keys.ts`), which opens the switcher.
    const e = await mountEditor(TS, { cursor: 0 });
    expect(e.press('KeyP', CTRL).defaultPrevented).toBe(false);
    expect(e.press('KeyW', CTRL).defaultPrevented).toBe(false);
    expect(e.press('Period', CTRL, '.').defaultPrevented).toBe(false);
  });

  it('Ctrl/Cmd+Shift+G passes through to the Git panel (no find previous there)', async () => {
    const e = await mountEditor(TS, { cursor: 0 });
    expect(e.press('KeyG', { ctrl: true, shift: true }).defaultPrevented).toBe(false);
    expect(e.parent.querySelector('.cm-search')).toBeNull();
    document.body.innerHTML = '';
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const mac = await mountEditor(TS, { cursor: 0 });
    expect(mac.press('KeyG', { meta: true, shift: true }).defaultPrevented).toBe(false);
    expect(mac.parent.querySelector('.cm-search')).toBeNull();
  });

  it('only Ctrl+/ is both an editor key and an app key: in the editor it comments', async () => {
    // Keys the app takes anywhere in the window; the composer's, the lists' and
    // the pickers' own keys act only where the focus is in them.
    const WINDOW = ['Global', 'Tabs', 'Files', 'Interface'];
    const appKeys = SHORTCUTS.filter((s) => WINDOW.includes(s.group));
    const same = (a: Combo, b: Combo) => a.length === b.length && a.every((k) => b.includes(k));
    const shared = appKeys
      .filter((s) => s.combos.some((c) => editorCombos('other').some((d) => same(c, d))))
      .map((s) => s.id);
    expect(shared).toEqual(['shortcuts']);

    const env = await setup();
    render(KeyboardShortcutsDialog, { context: env.context });
    const e = await mountEditor(TS, { cursor: 0 });
    // The key press bubbles from the editor up to the window, where the help listens.
    e.press('Slash', CTRL);
    expect(e.text()).toBe('// const a = 1;\nconst b = a;\n');
    await tick();
    expect(screen.queryByRole('dialog', { name: /keyboard shortcuts/i })).toBeNull();

    // Outside the editor it is still the shortcuts help.
    await fireEvent.keyDown(document.body, { key: '/', code: 'Slash', ctrlKey: true });
    await screen.findByRole('dialog', { name: /keyboard shortcuts/i });
  });
});
