import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OPENABLE,
  OPENABLE_DOTFILES,
  OPENABLE_NAMES,
  showsInFolder,
} from '../../src/lib/files/paths';

/** A `pub const NAME: &[&str] = &[…];` list of the Tauri side. */
const rustList = (name: string): string[] => {
  const source = readFileSync(resolve(process.cwd(), 'src-tauri/src/project_files.rs'), 'utf8');
  const body = new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\];`).exec(source)?.[1];
  if (!body) throw new Error(`${name} not found`);
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
};

describe('Open in editor', () => {
  it('the button names what the app does: the same kinds open as on the Tauri side', () => {
    expect([...OPENABLE].sort()).toEqual(rustList('OPENABLE').sort());
    expect([...OPENABLE_NAMES].sort()).toEqual(rustList('OPENABLE_NAMES').sort());
    expect([...OPENABLE_DOTFILES].sort()).toEqual(rustList('OPENABLE_DOTFILES').sort());
  });

  it('documents open; anything else is shown in its folder', () => {
    for (const windows of [true, false]) {
      for (const p of ['src/a.ts', 'README.md', 'img/Logo.PNG', 'docs/x.pdf', '.gitignore'])
        expect(showsInFolder(p, windows), p).toBe(false);
      for (const p of ['setup.py', 'run.cmd', 'tool.js', 'x.xyz', 'budget.xlsm', 'notes'])
        expect(showsInFolder(p, windows), p).toBe(true);
    }
  });

  it('kinds that may carry macros, or run on Windows, are shown in their folder', () => {
    for (const windows of [true, false])
      for (const p of ['a.doc', 'a.xls', 'a.ppt', 'a.xml', 'a.jsx', 'a.docm'])
        expect(showsInFolder(p, windows), p).toBe(true);
  });

  it('on Windows a dot name is judged by what follows the dot', () => {
    for (const p of [
      '.cmd',
      'src/.CMD',
      '.bat',
      '.js',
      '.vbs',
      '.ps1',
      '.lnk',
      '.url',
      '.scf',
      '.xyz',
      '.envrc',
    ])
      expect(showsInFolder(p, true), p).toBe(true);
    for (const p of ['.gitignore', '.editorconfig', '.env', 'a/.prettierrc'])
      expect(showsInFolder(p, true), p).toBe(false);
  });

  it('on Windows names it reads differently, and names without an extension, are shown', () => {
    for (const p of [
      'a.cmd.',
      'a.cmd ',
      'a.txt.',
      'a.txt:evil.cmd',
      'a.cmd:x.txt',
      'x.lnk',
      'x.URL',
      'x.scf',
      'RUN.CMD',
      '..cmd',
      'LICENSE',
      'Makefile',
    ])
      expect(showsInFolder(p, true), JSON.stringify(p)).toBe(true);
  });

  it('elsewhere dot files and known names open, as before', () => {
    for (const p of [
      '.gitignore',
      '.envrc',
      '.npmignore',
      '.gitconfig',
      '.zprofile',
      '.bash_aliases',
      '.flake8',
      '.pylintrc',
      '.clang-tidy',
      'Makefile',
      'LICENSE',
      'a.txt:b.md',
    ])
      expect(showsInFolder(p, false), p).toBe(false);
    for (const p of ['a.cmd.', 'a.cmd ', 'x.lnk', 'RUN.CMD', '..cmd'])
      expect(showsInFolder(p, false), p).toBe(true);
  });
});
