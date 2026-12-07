import type { FileDoc } from './file-doc.svelte';

/**
 * A file whose editor should take the keyboard focus once it is ready (quick
 * open: the file opens to be typed in). The file tab showing it takes the
 * request; a newer request replaces an older one.
 */
export const editorFocus = $state<{ doc: FileDoc | null }>({ doc: null });
