/** The ▶ gutter of package.json, Makefile, justfile and deno.json, in the real editor. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorHandle, type EditorOptions } from '../../src/lib/editor/editor';
import { isRunnableFile } from '../../src/lib/editor/run-gutter';

const made: { destroy: () => void }[] = [];
afterEach(() => {
  for (const e of made.splice(0)) e.destroy();
  document.body.innerHTML = '';
});

const noRects = (): DOMRectList =>
  Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const TEXT = '{\n  "scripts": {\n    "dev": "vite",\n    "build": "vite build"\n  }\n}\n';

const make = async (onRun: (name: string) => void): Promise<EditorHandle> => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const o: EditorOptions = {
    parent,
    path: 'package.json',
    name: 'package.json',
    text: TEXT,
    base: () => TEXT,
    readOnly: false,
    wrap: false,
    onChange: () => {},
    onSave: () => {},
    onSaveUnformatted: () => {},
    onFormat: () => {},
    onSwitcher: () => {},
    onCursor: () => {},
    onRun,
  };
  const e = await createEditor(o);
  made.push(e);
  return e;
};

const buttons = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>('button.cm-run-button'),
];

describe('isRunnableFile', () => {
  it('takes the config files that hold scripts', () => {
    expect(isRunnableFile('apps/web/package.json')).toBe(true);
    expect(isRunnableFile('Makefile')).toBe(true);
    expect(isRunnableFile('justfile')).toBe(true);
    expect(isRunnableFile('deno.json')).toBe(true);
  });
  it('leaves out Cargo.toml, pyproject.toml and other files', () => {
    expect(isRunnableFile('Cargo.toml')).toBe(false);
    expect(isRunnableFile('pyproject.toml')).toBe(false);
    expect(isRunnableFile('notes.json')).toBe(false);
  });
});

describe('run gutter', () => {
  it('draws a button titled "Run dev" on its line, and a click runs it', async () => {
    const onRun = vi.fn();
    const e = await make(onRun);
    e.setRunMarks([{ line: 3, name: 'dev', running: false }]);
    const [b, ...rest] = buttons();
    expect(rest).toEqual([]);
    expect(b!.title).toBe('Run dev');
    expect(b!.getAttribute('aria-label')).toBe('Run dev');
    b!.click();
    expect(onRun).toHaveBeenCalledWith('dev');
  });

  it('sits between the line numbers and the fold arrows, beside its script', async () => {
    const e = await make(() => {});
    e.setRunMarks([{ line: 3, name: 'dev', running: false }]);
    const gutters = [...document.querySelectorAll('.cm-gutter')].map((g) =>
      ['cm-lineNumbers', 'cm-run-gutter', 'cm-foldGutter'].find((c) => g.classList.contains(c)),
    );
    expect(gutters).toEqual(['cm-lineNumbers', 'cm-run-gutter', 'cm-foldGutter']);
  });

  it('says a running script is running', async () => {
    const e = await make(() => {});
    e.setRunMarks([{ line: 3, name: 'dev', running: true }]);
    expect(buttons()[0]!.title).toBe('dev is running: show output');
  });

  it('follows the marks given last, and none removes them', async () => {
    const e = await make(() => {});
    e.setRunMarks([{ line: 3, name: 'dev', running: false }]);
    e.setRunMarks([
      { line: 3, name: 'dev', running: true },
      { line: 4, name: 'build', running: false },
    ]);
    expect(buttons().map((b) => b.title)).toEqual(['dev is running: show output', 'Run build']);
    e.setRunMarks([]);
    expect(buttons()).toEqual([]);
  });
});
