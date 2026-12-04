/**
 * The editor, loaded on first use: the only way the app reaches CodeMirror,
 * so the chat view's bundle never holds it (tests/files/bundle.test.ts).
 */
type Editor = typeof import('./editor');

let loading: Promise<Editor> | null = null;

/** The editor module (loaded once; a failed load is tried again next time). */
export const loadEditor = (): Promise<Editor> =>
  (loading ??= import('./editor').catch((err: unknown) => {
    loading = null;
    throw err;
  }));

export type { DiffHandle, EditorHandle } from './editor';
