import type { ScriptEntry } from '@threadgarden/protocol';
import type { ProcessTabSpec } from '../state/workspaces.svelte';

/**
 * What a file tab needs to put a ▶ beside the scripts of a config file
 * (package.json, Makefile, justfile, deno.json): the chat provides it, and
 * only where processes run (not the phone, not an older or away machine).
 */
export type ScriptRunner = {
  /** The scripts of the config file at `path` (relative to the chat's folder). */
  detect: (path: string) => Promise<ScriptEntry[]>;
  /** The output tab of the script's run in `folder` while it runs (reads live state), else undefined. */
  runningTab: (
    folder: string,
    file: ScriptEntry['file'],
    name: string,
  ) => ProcessTabSpec | undefined;
  /** Shows the output of the running script, or starts it and opens its tab; resolves to a problem to show, or null. */
  run: (folder: string, file: ScriptEntry['file'], name: string) => Promise<string | null>;
};
