import { z } from 'zod';
import { SHELL_COMMAND_MAX, ShellSizeSchema } from './shell.js';

/** Advertised in `hello` by a service whose PTY module loaded; added at runtime. */
export const PROCESSES_CAPABILITY = 'processes';

export const PROCESS_ERRORS = {
  /** The service has no PTY, or the chat has no folder. */
  unsupported: 'PROCESS_UNSUPPORTED',
  /** No such run. */
  notFound: 'PROCESS_NOT_FOUND',
  /** The run is over. */
  notRunning: 'PROCESS_NOT_RUNNING',
  /** The process couldn't be started. */
  failed: 'PROCESS_FAILED',
  /** The entry is no longer in its config file. */
  entryGone: 'ENTRY_GONE',
  /** A saved command already has that name. */
  nameTaken: 'NAME_TAKEN',
} as const;

/** How much output the service keeps for a process, in characters (1 MB). */
export const PROCESS_SCROLLBACK_CHARS = 1_048_576;
export const PROCESS_NAME_MAX = 64;

/** The files scripts are read from. */
export const PROCESS_CONFIG_FILES = [
  'package.json',
  'Makefile',
  'makefile',
  'GNUmakefile',
  'justfile',
  'deno.json',
  'deno.jsonc',
  'Cargo.toml',
  'pyproject.toml',
] as const;

export const ProcessSourceSchema = z.enum(['npm', 'make', 'just', 'deno', 'cargo', 'python']);
export type ProcessSource = z.infer<typeof ProcessSourceSchema>;

const ConfigFileSchema = z.enum(PROCESS_CONFIG_FILES);

export const ScriptEntrySchema = z.object({
  kind: z.literal('script'),
  source: ProcessSourceSchema,
  file: ConfigFileSchema,
  name: z.string(),
  command: z.string(),
  line: z.number().int().min(1).optional(),
});
export type ScriptEntry = z.infer<typeof ScriptEntrySchema>;

export const SavedCommandSchema = z.object({
  kind: z.literal('saved'),
  id: z.string(),
  name: z.string().trim().min(1).max(PROCESS_NAME_MAX),
  command: z.string().trim().min(1).max(SHELL_COMMAND_MAX),
});
export type SavedCommand = z.infer<typeof SavedCommandSchema>;

export const ProcessEntrySchema = z.discriminatedUnion('kind', [
  ScriptEntrySchema,
  SavedCommandSchema,
]);
export type ProcessEntry = z.infer<typeof ProcessEntrySchema>;

export const EntryRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('script'), file: ConfigFileSchema, name: z.string() }),
  z.object({ kind: z.literal('saved'), id: z.string() }),
]);
export type EntryRef = z.infer<typeof EntryRefSchema>;

export const ProcessRunSchema = z.object({
  runId: z.string(),
  /** Opaque, stable per run folder and entry. */
  key: z.string(),
  name: z.string(),
  command: z.string(),
  /** Absolute. */
  runFolder: z.string(),
  entry: EntryRefSchema,
  cols: ShellSizeSchema.shape.cols,
  rows: ShellSizeSchema.shape.rows,
  startedAt: z.number(),
  state: z.enum(['running', 'stopping', 'ended']),
  endedAt: z.number().optional(),
  exitCode: z.number().int().nullable().optional(),
  endReason: z.enum(['exit', 'stopped', 'restart']).optional(),
  port: z.number().int().optional(),
  url: z.string().optional(),
});
export type ProcessRun = z.infer<typeof ProcessRunSchema>;

export const ProcessListSchema = z.object({
  /** Per-folder opt-in to agent actions and output requests. Absent on older services. */
  agentAccess: z.boolean().optional(),
  entries: z.array(ProcessEntrySchema),
  notes: z.array(z.object({ file: z.string(), message: z.string() })),
  runs: z.array(
    ProcessRunSchema.extend({
      /** The run folder relative to the chat's: '' for itself, '/' separators. */
      folder: z.string(),
    }),
  ),
});
export type ProcessList = z.infer<typeof ProcessListSchema>;

export const ProcessViewSchema = z.object({
  run: ProcessRunSchema,
  /** The scrollback. */
  output: z.string(),
  /** How many emitted characters came before `output`. */
  offset: z.number().int().nonnegative(),
});
export type ProcessView = z.infer<typeof ProcessViewSchema>;
