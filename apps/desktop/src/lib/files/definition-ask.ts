import type { FileDefinitionTarget } from '@threadgarden/protocol';
import type { Api } from '#lib/state/api.js';
import type { Place } from './jump-history';

/** Go to definition from a place in a file: the name there, and the file's unsaved text. */
export type DefinitionAsk = Place & { name: string | null; content?: string };

/** What go to definition does: open one place, offer several, or say why not. */
export type DefinitionOutcome =
  { open: FileDefinitionTarget } | { pick: FileDefinitionTarget[] } | { note: string };

/**
 * Asks the chat's machine where the name at `ask` is defined (`files.definition`),
 * or, on a machine without it, says to update.
 */
export const askDefinition = async (
  api: Api | null,
  sessionId: string,
  ask: DefinitionAsk,
  o: { supported: boolean; machineName: string },
): Promise<DefinitionOutcome> => {
  if (!o.supported)
    return { note: `Update Threadgarden on ${o.machineName} to go to definitions.` };
  if (!api) return { note: `Can't reach ${o.machineName}.` };
  const name = ask.name ?? 'this';
  try {
    const r = await api.request('files.definition', {
      sessionId,
      path: ask.path,
      line: ask.line,
      column: ask.column,
      ...(ask.content === undefined ? {} : { content: ask.content }),
    });
    if (r.targets.length === 1) return { open: r.targets[0]! };
    if (r.targets.length > 1) return { pick: r.targets };
    if (r.outside) return { note: `${name} is defined outside this chat's folder (${r.outside}).` };
    return { note: `No definition found for ${name}.` };
  } catch (err) {
    return {
      note: `Couldn't find the definition: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
};
