import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ICON_NAMES,
  fileIcon,
  folderIcon,
  iconUrl,
  type FileTypeIcon,
} from '../../src/lib/files/icons';

const DIR = resolve(process.cwd(), 'static/file-icons');
const name = (icon: FileTypeIcon) => icon.name;

describe('file icons', () => {
  it('picks an icon by extension, the longest known one first', () => {
    expect(name(fileIcon('a.ts'))).toBe('typescript');
    expect(name(fileIcon('src/lib/a.tsx'))).toBe('react_ts');
    expect(name(fileIcon('a.js'))).toBe('javascript');
    expect(name(fileIcon('a.mjs'))).toBe('javascript');
    expect(name(fileIcon('types.d.ts'))).toBe('typescript-def');
    expect(name(fileIcon('greet.test.ts'))).toBe('test-ts');
    expect(name(fileIcon('greet.spec.js'))).toBe('test-js');
    expect(name(fileIcon('App.svelte'))).toBe('svelte');
    expect(name(fileIcon('main.rs'))).toBe('rust');
    expect(name(fileIcon('main.py'))).toBe('python');
    expect(name(fileIcon('notes.md'))).toBe('markdown');
    expect(name(fileIcon('data.json'))).toBe('json');
    expect(name(fileIcon('ci.yml'))).toBe('yaml');
    expect(name(fileIcon('run.sh'))).toBe('console');
    expect(name(fileIcon('logo.PNG'))).toBe('image');
  });

  it('knows well-known file names, whatever their case', () => {
    expect(name(fileIcon('package.json'))).toBe('nodejs');
    expect(name(fileIcon('apps/desktop/package.json'))).toBe('nodejs');
    expect(name(fileIcon('Dockerfile'))).toBe('docker');
    expect(name(fileIcon('.gitignore'))).toBe('git');
    expect(name(fileIcon('README.md'))).toBe('readme');
    expect(name(fileIcon('LICENSE'))).toBe('license');
    expect(name(fileIcon('Cargo.toml'))).toBe('rust');
    expect(name(fileIcon('CLAUDE.md'))).toBe('claude');
    expect(name(fileIcon('tsconfig.json'))).toBe('tsconfig');
    expect(name(fileIcon('Makefile'))).toBe('makefile');
  });

  it('matches name patterns: tsconfig.*.json, .env.*, Dockerfile.*', () => {
    expect(name(fileIcon('tsconfig.base.json'))).toBe('tsconfig');
    expect(name(fileIcon('.env'))).toBe('tune');
    expect(name(fileIcon('.env.production'))).toBe('tune');
    expect(name(fileIcon('Dockerfile.dev'))).toBe('docker');
  });

  it('falls back to the generic file icon', () => {
    expect(name(fileIcon('weird.zzz'))).toBe('file');
    expect(name(fileIcon('NOEXT'))).toBe('file');
    expect(name(fileIcon('.hidden'))).toBe('file');
    expect(name(fileIcon(''))).toBe('file');
  });

  it('gives folders an open and a closed icon, named ones their own', () => {
    expect(name(folderIcon('pkg', false))).toBe('folder');
    expect(name(folderIcon('pkg', true))).toBe('folder-open');
    expect(name(folderIcon('src', false))).toBe('folder-src');
    expect(name(folderIcon('a/b/src', true))).toBe('folder-src-open');
    expect(name(folderIcon('Tests', false))).toBe('folder-test');
    expect(name(folderIcon('node_modules', false))).toBe('folder-node');
    expect(name(folderIcon('.git', true))).toBe('folder-git-open');
  });

  it('has a light-look variant where the icon is too pale on light backgrounds', () => {
    expect(fileIcon('Cargo.lock').light).toBeUndefined();
    expect(fileIcon('pnpm-lock.yaml')).toEqual({ name: 'pnpm', light: 'pnpm_light' });
    expect(fileIcon('config.toml')).toEqual({ name: 'toml', light: 'toml_light' });
  });

  it('serves icons from the bundled set', () => {
    expect(iconUrl('typescript')).toBe('/file-icons/typescript.svg');
  });

  it('bundles exactly the icons it uses, and their licence', () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith('.svg'));
    const used = [...ICON_NAMES].map((n) => `${n}.svg`).sort();
    expect(files.sort()).toEqual(used);
    for (const f of files) expect(readFileSync(resolve(DIR, f), 'utf8')).toMatch(/^<svg[\s>]/);
    expect(existsSync(resolve(DIR, 'LICENSE'))).toBe(true);
    expect(readFileSync(resolve(DIR, 'LICENSE'), 'utf8')).toMatch(/Material Extensions/);
  });
});
