/**
 * The project-related service methods (folders, create, clone, GitHub) as plain
 * calls on one machine's client, so components and tests need not know the wire shape.
 */
import {
  AUTO_RESUME_CAPABILITY,
  CHAT_THREADS_CAPABILITY,
  TODO_TOOLS_CAPABILITY,
  CLAUDE_LOGIN_CAPABILITY,
  CODEX_LOGIN_CAPABILITY,
  CONTINUATION_CAPABILITY,
  CODEX_FORK_CAPABILITY,
  FILES_CAPABILITY,
  FILES_BLAME_CAPABILITY,
  FILES_FORMAT_CAPABILITY,
  FILES_RESOLVE_CAPABILITY,
  FILES_DEFINITION_CAPABILITY,
  FILES_MANAGE_CAPABILITY,
  GIT_CAPABILITY,
  MCP_CAPABILITY,
  MCP_CONFIG_CAPABILITY,
  MOVE_CAPABILITY,
  PROCESSES_CAPABILITY,
  PROJECTS_CAPABILITY,
  SHELL_CAPABILITY,
  TITLE_SUGGEST_CAPABILITY,
  ProjectNameSchema,
  type CloneJob,
  type FolderListing,
  type GithubStatus,
  type Params,
  type Repo,
  type Result,
} from '@threadgarden/protocol';
import type { Api } from './state/api';
import type { MachineEntry } from './state/machines.svelte';

/** Ruling P9: what the New project tab says under a name the pattern or length refuses. */
export const NAME_HINT = 'Letters, digits, . _ - only (at most 100)';
const TRAILING_DOT = "A name can't end with '.'";

/**
 * Why `name` can't be a project's name, in the dialog's words; null when it can.
 * Windows device names are known only to the service, which refuses them itself.
 */
export const nameProblem = (name: string): string | null => {
  const checked = ProjectNameSchema.safeParse(name);
  if (checked.success) return null;
  const said = checked.error.issues.map((i) => i.message);
  return said.every((m) => m === TRAILING_DOT) ? TRAILING_DOT : NAME_HINT;
};

/** The machine's service can browse folders and create or clone projects. */
export const supportsProjects = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(PROJECTS_CAPABILITY);

/** The machine's service can export and import a chat (Move to…). */
export const supportsMove = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(MOVE_CAPABILITY);

/** The machine's service can list and manage a chat's MCP servers. */
export const supportsMcp = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(MCP_CAPABILITY);

/** The machine's service can add and remove MCP servers (not only list them). */
export const supportsMcpConfig = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(MCP_CONFIG_CAPABILITY);

/** The machine's service continues chats by itself after a usage limit (`autoResume`). */
export const supportsAutoResume = (m: MachineEntry | null | undefined): boolean =>
  !!m?.info?.capabilities.includes(AUTO_RESUME_CAPABILITY);

export const supportsChatThreads = (m: MachineEntry | null | undefined): boolean =>
  !!m?.info?.capabilities.includes(CHAT_THREADS_CAPABILITY);

/** The machine's service can turn Claude Code's to-do tools on for its chats (`claudeTodoTools`). */
export const supportsTodoTools = (m: MachineEntry | null | undefined): boolean =>
  !!m?.info?.capabilities.includes(TODO_TOOLS_CAPABILITY);

export const supportsCodexLogin = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(CODEX_LOGIN_CAPABILITY);

export const supportsClaudeLogin = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(CLAUDE_LOGIN_CAPABILITY);

/** The machine's service can continue a chat with the other agent (`chat.continue`). */
export const supportsContinuation = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(CONTINUATION_CAPABILITY);
/** The machine's service can fork Codex chats (older ones refuse to). */
export const supportsCodexFork = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(CODEX_FORK_CAPABILITY);

/** The machine's service can run `!` commands in a chat. */
export const supportsShell = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(SHELL_CAPABILITY);

/** The machine's service runs project processes (scripts and saved commands). */
export const supportsProcesses = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(PROCESSES_CAPABILITY);

/** The machine's service suggests chat names on request (the Rename wand, Regenerate name). */
export const supportsTitleSuggest = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(TITLE_SUGGEST_CAPABILITY);

/** The machine's service serves a chat's files (`files.*`, protocol 17). */
export const supportsFiles = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_CAPABILITY);

/** The machine's service formats a chat's files with the project's tools (`files.format`). */
export const supportsFilesFormat = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_FORMAT_CAPABILITY);

/** The machine's service finds a linked file by its path ending (`files.resolve`). */
export const supportsFilesResolve = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_RESOLVE_CAPABILITY);
/** The machine's service blames a chat's files (`files.blame`). */
export const supportsFilesBlame = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_BLAME_CAPABILITY);

/** The machine renames and deletes a chat's files and makes folders (`files-manage`). */
export const supportsFilesManage = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_MANAGE_CAPABILITY);

/** The machine's service finds where a name is defined (`files.definition`). */
export const supportsFilesDefinition = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(FILES_DEFINITION_CAPABILITY);

/** The machine's service serves git in a chat (`git.*`, the Git panel). */
export const supportsGit = (m: MachineEntry | undefined): boolean =>
  !!m?.info?.capabilities.includes(GIT_CAPABILITY);

export const projectsApi = (api: Api) => ({
  list: (path: string): Promise<FolderListing> => api.request('folders.list', { path }),
  complete: async (partial: string): Promise<string[]> =>
    (await api.request('folders.complete', { partial })).matches,
  makeFolder: async (parent: string, name: string): Promise<string> =>
    (await api.request('folders.create', { parent, name })).path,
  createIn: async (): Promise<string> => (await api.request('projects.createIn', {})).path,
  create: (p: Params<'projects.create'>): Promise<Result<'projects.create'>> =>
    api.request('projects.create', p),
  clone: (p: Params<'projects.clone'>): Promise<Result<'projects.clone'>> =>
    api.request('projects.clone', p),
  job: (jobId: string): Promise<CloneJob> => api.request('projects.job', { jobId }),
  cancel: async (jobId: string): Promise<void> => {
    await api.request('projects.cancel', { jobId });
  },
  origins: async (): Promise<string[]> => (await api.request('projects.origins', {})).repos,
  githubStatus: (): Promise<GithubStatus> => api.request('github.status', {}),
  repos: async (): Promise<Repo[]> => (await api.request('github.repos', {})).repos,
});

export type ProjectsApi = ReturnType<typeof projectsApi>;
