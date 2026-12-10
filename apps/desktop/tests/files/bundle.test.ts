import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The editor loads on first use (spec "Anti-goals": nothing slows the chat
 * view): CodeMirror is imported only inside src/lib/editor/, and the rest of
 * the app reaches that folder through `load.ts` (a dynamic import) and the
 * CodeMirror-free `palette.ts` and `names.ts`.
 */
const SRC = resolve(process.cwd(), 'src');
const LAZY = new Set([
  'lib/editor/editor.ts',
  'lib/editor/theme.ts',
  'lib/editor/languages.ts',
  'lib/editor/vscode-keys.ts',
  'lib/editor/add-to-chat-key.ts',
  'lib/editor/definition.ts',
  'lib/editor/blame.ts',
  'lib/editor/hunk-actions.ts',
  'lib/editor/run-gutter.ts',
]);

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|svelte)$/.test(name) ? [path] : [];
  });

/** Every static `import … from '…'` (and `export … from`) of a file. */
const staticImports = (code: string): string[] =>
  [...code.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+['"]([^'"]+)['"]/gms)]
    .filter((m) => !/^\s*(?:import|export)\s+type\s/.test(m[0]))
    .map((m) => m[1]!);

describe('the editor stays out of the chat view', () => {
  const all = files(SRC).map((p) => ({
    rel: relative(SRC, p).replace(/\\/g, '/'),
    code: readFileSync(p, 'utf8'),
  }));

  it('imports CodeMirror only in the lazily loaded editor files', () => {
    const offenders = all
      .filter((f) => !LAZY.has(f.rel))
      .filter((f) => staticImports(f.code).some((s) => /^@(codemirror|lezer)\//.test(s)))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  /** Where an import points, relative to src/ (`#lib/…` and relative paths), without its extension. */
  const target = (from: string, spec: string): string | null => {
    const path = spec.startsWith('#lib/')
      ? `lib/${spec.slice(5)}`
      : spec.startsWith('.')
        ? posix.join(posix.dirname(from), spec)
        : null;
    return path?.replace(/\.(js|ts)$/, '') ?? null;
  };

  it('reaches the editor itself only through a dynamic import', () => {
    const lazy = new Set([...LAZY].map((p) => p.replace(/\.ts$/, '')));
    const offenders = all
      .filter((f) => !LAZY.has(f.rel))
      .filter((f) => staticImports(f.code).some((s) => lazy.has(target(f.rel, s) ?? '')))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
    expect(readFileSync(join(SRC, 'lib/editor/load.ts'), 'utf8')).toContain("import('./editor')");
  });
});
