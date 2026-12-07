/**
 * The grammar of each language the editor highlights, loaded on first use
 * (each its own chunk). Part of the editor, which loads lazily.
 */
import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { languageOf, type LanguageId } from './names';

/** A legacy (stream) mode as a language. */
const legacy = async <T>(load: Promise<StreamParser<T>>): Promise<Extension> =>
  StreamLanguage.define(await load);

const LOADERS: Record<LanguageId, () => Promise<Extension>> = {
  typescript: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  tsx: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true }),
  javascript: async () => (await import('@codemirror/lang-javascript')).javascript(),
  jsx: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true }),
  json: async () => (await import('@codemirror/lang-json')).json(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  // Close enough: markup with script and style blocks.
  svelte: async () => (await import('@codemirror/lang-html')).html(),
  vue: async () => (await import('@codemirror/lang-html')).html(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  scss: async () => (await import('@codemirror/lang-css')).css(),
  less: async () => (await import('@codemirror/lang-css')).css(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  python: async () => (await import('@codemirror/lang-python')).python(),
  rust: async () => (await import('@codemirror/lang-rust')).rust(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  toml: () => legacy(import('@codemirror/legacy-modes/mode/toml').then((m) => m.toml)),
  shell: () => legacy(import('@codemirror/legacy-modes/mode/shell').then((m) => m.shell)),
  powershell: () =>
    legacy(import('@codemirror/legacy-modes/mode/powershell').then((m) => m.powerShell)),
  go: () => legacy(import('@codemirror/legacy-modes/mode/go').then((m) => m.go)),
  c: () => legacy(import('@codemirror/legacy-modes/mode/clike').then((m) => m.c)),
  cpp: () => legacy(import('@codemirror/legacy-modes/mode/clike').then((m) => m.cpp)),
  csharp: () => legacy(import('@codemirror/legacy-modes/mode/clike').then((m) => m.csharp)),
  java: () => legacy(import('@codemirror/legacy-modes/mode/clike').then((m) => m.java)),
  kotlin: () => legacy(import('@codemirror/legacy-modes/mode/clike').then((m) => m.kotlin)),
  swift: () => legacy(import('@codemirror/legacy-modes/mode/swift').then((m) => m.swift)),
  ruby: () => legacy(import('@codemirror/legacy-modes/mode/ruby').then((m) => m.ruby)),
  lua: () => legacy(import('@codemirror/legacy-modes/mode/lua').then((m) => m.lua)),
  perl: () => legacy(import('@codemirror/legacy-modes/mode/perl').then((m) => m.perl)),
  sql: () => legacy(import('@codemirror/legacy-modes/mode/sql').then((m) => m.standardSQL)),
  ini: () => legacy(import('@codemirror/legacy-modes/mode/properties').then((m) => m.properties)),
  dockerfile: () =>
    legacy(import('@codemirror/legacy-modes/mode/dockerfile').then((m) => m.dockerFile)),
  diff: () => legacy(import('@codemirror/legacy-modes/mode/diff').then((m) => m.diff)),
};

/** The file's grammar; null for plain text (or a grammar that failed to load). */
export const languageFor = async (path: string): Promise<Extension | null> => {
  const id = languageOf(path);
  if (!id) return null;
  try {
    return await LOADERS[id]();
  } catch {
    return null;
  }
};
