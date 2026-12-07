import { DARK_STYLES, LIGHT_STYLES } from '@threadgarden/protocol';
import { bundledThemes } from 'shiki/themes';
import { describe, expect, it } from 'vitest';
import { isNamedStyle } from '../../src/lib/appearance';
import {
  CODE_PALETTES,
  codeThemeFor,
  paletteTheme,
  type CodePalette,
} from '../../src/lib/code-themes';

const palette: CodePalette = {
  foreground: '#111111',
  comment: '#222222',
  keyword: '#333333',
  string: '#444444',
  number: '#555555',
  function: '#666666',
  type: '#777777',
  property: '#888888',
};

describe('code themes', () => {
  it('built-in styles keep GitHub light and dark', () => {
    for (const style of ['default', 'warm'] as const)
      expect(codeThemeFor('light', style)).toBe('github-light');
    for (const style of ['default', 'dim', 'midnight'] as const)
      expect(codeThemeFor('dark', style)).toBe('github-dark');
  });

  it('a theme after an editor scheme uses shiki’s theme of that scheme', () => {
    expect(codeThemeFor('dark', 'dracula')).toBe('dracula');
    expect(codeThemeFor('dark', 'nord')).toBe('nord');
    expect(codeThemeFor('dark', 'tokyo-night')).toBe('tokyo-night');
    expect(codeThemeFor('dark', 'one-dark')).toBe('one-dark-pro');
    expect(codeThemeFor('dark', 'gruvbox-dark')).toBe('gruvbox-dark-medium');
    expect(codeThemeFor('dark', 'catppuccin-mocha')).toBe('catppuccin-mocha');
    expect(codeThemeFor('dark', 'github-dark')).toBe('github-dark-default');
    expect(codeThemeFor('light', 'github-light')).toBe('github-light-default');
    expect(codeThemeFor('light', 'solarized-light')).toBe('solarized-light');
    expect(codeThemeFor('light', 'catppuccin-latte')).toBe('catppuccin-latte');
  });

  it('our own palettes get a theme of their own; every other name is one shiki bundles', () => {
    const own = new Set(Object.keys(CODE_PALETTES));
    const names = [
      ...LIGHT_STYLES.map((style) => [style, codeThemeFor('light', style)] as const),
      ...DARK_STYLES.map((style) => [style, codeThemeFor('dark', style)] as const),
    ];
    for (const [style, name] of names) {
      if (own.has(style)) expect(name).toBe(`threadgarden-${style}`);
      else expect(Object.keys(bundledThemes)).toContain(name);
    }
    // Each own palette is a named style.
    for (const style of own) expect(isNamedStyle(style as never)).toBe(true);
  });

  it('turns a palette into a shiki theme', () => {
    const t = paletteTheme('threadgarden-test', 'dark', palette);
    expect(t).toMatchObject({ name: 'threadgarden-test', type: 'dark' });
    expect(t.colors).toMatchObject({ 'editor.foreground': '#111111' });
    const colourOf = (scope: string) =>
      t.tokenColors!.find((r) => ([] as string[]).concat(r.scope ?? []).includes(scope))?.settings
        .foreground;
    expect(colourOf('comment')).toBe('#222222');
    expect(colourOf('keyword')).toBe('#333333');
    expect(colourOf('storage.type')).toBe('#333333');
    expect(colourOf('string')).toBe('#444444');
    expect(colourOf('constant.numeric')).toBe('#555555');
    expect(colourOf('entity.name.function')).toBe('#666666');
    expect(colourOf('entity.name.type')).toBe('#777777');
    expect(colourOf('variable.other.property')).toBe('#888888');
    // The default colour: the palette's text.
    expect(t.tokenColors![0]).toEqual({ settings: { foreground: '#111111' } });
    // Every colour comes from the palette.
    const used = new Set(t.tokenColors!.map((r) => r.settings.foreground));
    for (const c of used) expect(Object.values(palette)).toContain(c);
  });
});
