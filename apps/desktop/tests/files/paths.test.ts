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
    for (const p of [
      'src/a.ts',
      'README.md',
      'img/Logo.PNG',
      'docs/x.pdf',
      '.gitignore',
      'Makefile',
    ])
      expect(showsInFolder(p), p).toBe(false);
    for (const p of ['setup.py', 'run.cmd', 'tool.js', 'x.xyz', 'budget.xlsm', 'notes'])
      expect(showsInFolder(p), p).toBe(true);
  });

  it('a dot name is judged by what follows the dot, as Windows reads it', () => {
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
    ])
      expect(showsInFolder(p), p).toBe(true);
    for (const p of ['.gitignore', '.editorconfig', '.env', 'a/.prettierrc'])
      expect(showsInFolder(p), p).toBe(false);
  });

  it('names Windows reads differently are shown in their folder', () => {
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
    ])
      expect(showsInFolder(p), JSON.stringify(p)).toBe(true);
  });
});
