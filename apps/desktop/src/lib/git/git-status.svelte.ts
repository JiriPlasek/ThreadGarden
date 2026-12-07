/**
 * Each chat's `git.status`, shared by the Git panel and the Files tree (one
 * store per chat, by chat key, made on first use; dropped once the chat's
 * tab is closed and no panel shows it).
 *
 * It is asked again (spec, "How live the tree markers are"), while a panel
 * that shows it is on screen (`markVisible`):
 * - on `git.changed`, and on `files.changed` once the notices settle (300 ms);
 * - when one of the agent's tool calls that can write ends (Edit, Write,
 *   MultiEdit, NotebookEdit, Bash, Codex's patches and commands);
 * - when a turn ends, and when the window gets the focus;
 * - every 10 s (skipped while a request runs);
 * - and each time a panel showing it opens, and when the machine connects again.
 *
 * One request at a time: a refresh asked during one runs once after it,
 * however many were asked. No recursive watch of the worktree.
 */
import { GIT_ERRORS, type ChatItem, type GitStatus } from '@threadgarden/protocol';
import { coalesced } from '../files/coalesce';
import { UNREACHABLE } from '../files/file-doc.svelte';
import { RequestError } from '../service/client';
import { supportsGit } from '../projects';
import type { Api } from '../state/api';
import { machineAway, machineNameOf, type MachinesState } from '../state/machines.svelte';
import { parseChatKey } from '../state/refs';
import type { Scopes } from '../state/scope';
import type { TabsState } from '../state/tabs.svelte';
import { gitProblemText, gitUnsupportedText } from './git-client';

/** How often status is asked while a panel shows it. */
export const GIT_POLL_MS = 10_000;
/** How long `files.changed` notices settle before status is asked again. */
export const GIT_SETTLE_MS = 300;
/** `errorCode` for a machine whose service has no `git`. */
export const GIT_UNSUPPORTED = 'GIT_UNSUPPORTED';

/** The agent's tools that can change files (Codex's commands come as `Bash`, its patches as `CodexPatch`). */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'CodexPatch',
]);

/**
 * `p` as `/`-separated parts with no empty or `.` part and no leading or
 * trailing `/` (`''`: the top); null when it has a `..` part.
 */
const normalised = (p: string): string | null => {
  const parts = p
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.');
  return parts.includes('..') ? null : parts.join('/');
};

/**
 * Where `path` (relative to the repository's top) is under the chat's folder
 * `prefix`. The folder itself is not: nothing acts on it. Both are
 * normalised first, and a `..` in either is never inside.
 */
export const isInsideChat = (prefix: string, path: string): boolean => {
  const pre = normalised(prefix);
  const p = normalised(path);
  if (pre === null || p === null || p === '') return false;
  return pre === '' || p.startsWith(`${pre}/`);
};

/**
 * `path` (relative to the repository's top) relative to the chat's folder,
 * as `files.*` and the Files tree name it (`''`: the folder itself); null
 * when it is outside the folder, or has a `..`.
 */
export const chatRelative = (prefix: string, path: string): string | null => {
  const pre = normalised(prefix);
  const p = normalised(path);
  if (pre === null || p === null) return null;
  if (pre === '') return p;
  if (p === pre) return '';
  return p.startsWith(`${pre}/`) ? p.slice(pre.length + 1) : null;
};

/** What the stores need of the app: each machine's client, whether it has `git`, its name. */
export type GitDeps = {
  /** The machine's client while it is connected; null while it is away. */
  apiFor: (machineId: string) => Api | null;
  /**
   * The machine's service serves `git.*` (the `git` capability); undefined
   * while that isn't known yet (no `hello` heard from it).
   */
  supports: (machineId: string) => boolean | undefined;
  /** The machine's name, for "Update Threadgarden on ‹machine› for Git." */
  machineName: (machineId: string) => string;
};

const NO_DEPS: GitDeps = {
  apiFor: () => null,
  supports: () => false,
  machineName: () => '',
};

const endsWriteTool = (item: ChatItem): boolean =>
  item.kind === 'toolCall' && item.status !== 'running' && WRITE_TOOLS.has(item.name);

/** One chat's git status. */
export class GitStatusStore {
  /** The last status the machine answered; null before the first, or with none to show. */
  status = $state.raw<GitStatus | null>(null);
  /** Why there is no fresh status, in the panel's words; null when the last request worked. */
  error = $state<string | null>(null);
  /** The code behind `error`: `GIT_ERRORS`, `GIT_UNSUPPORTED`, `UNREACHABLE`, … */
  errorCode = $state<string | null>(null);
  /**
   * A `git.status` request is running, or the machine's capabilities aren't
   * known yet (asked again once it connects).
   */
  loading = $state(false);
  /**
   * Bumped by every `git.changed` for the chat (shown or not): History,
   * Stashes and Branches reload when it moves.
   */
  generation = $state(0);

  readonly key: string;
  readonly machineId: string;
  readonly sessionId: string;

  /** How many panels show it now (`markVisible`). */
  private shown = 0;
  private poll: ReturnType<typeof setInterval> | undefined;
  private settle: ReturnType<typeof setTimeout> | undefined;
  /** The chat's last `chat.status`, to tell a turn's end. */
  lastChatStatus: string | null = null;

  constructor(
    key: string,
    private readonly owner: GitStatuses,
  ) {
    const ref = parseChatKey(key);
    if (!ref) throw new Error(`Not a chat key: ${key}`);
    this.key = key;
    this.machineId = ref.machineId;
    this.sessionId = ref.sessionId;
  }

  /** A panel showing it is on screen. */
  get visible(): boolean {
    return this.shown > 0;
  }

  /** Asks for the status now (or once more after the request running). */
  refresh = (): Promise<void> => this.load();

  /**
   * `path` (relative to the repository's top) is under the chat's folder (not
   * the folder itself); everything is before any status.
   */
  insideChat = (path: string): boolean =>
    this.status ? isInsideChat(this.status.chatPrefix, path) : true;

  /** `path` relative to the chat's folder; null when outside it (or before any status). */
  chatPath = (path: string): string | null =>
    this.status ? chatRelative(this.status.chatPrefix, path) : null;

  /** Something may have changed: asked again at once while visible. */
  changed = (): void => {
    if (this.visible) void this.refresh();
  };

  /** `git.changed`: the views that read more than status reload, and status is asked again. */
  repoChanged = (): void => {
    this.generation++;
    this.changed();
  };

  /** A watched file changed on disk: asked again once the notices settle. */
  diskChanged = (): void => {
    if (!this.visible) return;
    clearTimeout(this.settle);
    this.settle = setTimeout(() => void this.refresh(), GIT_SETTLE_MS);
  };

  /** A panel showing it opened (`on`) or closed. */
  setVisible = (on: boolean): void => {
    const was = this.visible;
    this.shown = Math.max(0, this.shown + (on ? 1 : -1));
    if (!was && this.visible) {
      void this.refresh();
      this.poll = setInterval(() => {
        if (!this.loading) void this.refresh();
      }, GIT_POLL_MS);
    } else if (was && !this.visible) {
      this.stop();
    }
  };

  /** No more timers (the store is dropped, or no panel shows it). */
  stop = (): void => {
    clearInterval(this.poll);
    clearTimeout(this.settle);
    this.poll = undefined;
  };

  private readonly load = coalesced(async () => {
    const deps = this.owner.deps;
    const name = deps.machineName(this.machineId);
    const supported = deps.supports(this.machineId);
    if (supported === undefined) {
      // Not known yet: the machine connecting asks again (`listen`).
      this.loading = true;
      this.owner.listen(this.machineId);
      return;
    }
    if (!supported) {
      this.loading = false;
      this.fail(GIT_UNSUPPORTED, gitUnsupportedText(name), true);
      return;
    }
    const api = deps.apiFor(this.machineId);
    if (!api) {
      this.loading = false;
      this.fail(UNREACHABLE, "The chat's machine isn't connected.", false);
      return;
    }
    this.owner.listen(this.machineId);
    this.loading = true;
    try {
      this.status = await api.request('git.status', { sessionId: this.sessionId });
      this.error = null;
      this.errorCode = null;
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'ERROR';
      const message = err instanceof Error ? err.message : String(err);
      this.fail(code, gitProblemText(code, message, name), code === GIT_ERRORS.notARepo);
    } finally {
      this.loading = false;
    }
  });

  /** `forget`: there is no status to show at all (not a repository, no git there). */
  private fail = (code: string, text: string, forget: boolean): void => {
    if (forget) this.status = null;
    this.error = text;
    this.errorCode = code;
  };
}

/** Every chat's git status, by chat key (`machineId/sessionId`). */
export class GitStatuses {
  deps: GitDeps = NO_DEPS;
  private readonly all = new Map<string, GitStatusStore>();
  private readonly listening = new WeakSet<Api>();
  /** The chats still open (`keep`); null until told, when every store stays. */
  private open: ReadonlySet<string> | null = null;

  init = (deps: GitDeps): void => {
    this.deps = deps;
  };

  /** The chat's store (made on first use). Throws on anything but a chat key. */
  of = (chatKey: string): GitStatusStore => {
    let s = this.all.get(chatKey);
    if (!s) {
      s = new GitStatusStore(chatKey, this);
      this.all.set(chatKey, s);
      this.listen(s.machineId);
    }
    return s;
  };

  /** The chat's store when it has one (none made). */
  find = (chatKey: string): GitStatusStore | undefined => this.all.get(chatKey);

  /**
   * A panel showing chat `chatKey`'s status is on screen: polls while any
   * shows it. The returned function says it closed; calling it again does
   * nothing.
   */
  markVisible = (chatKey: string): (() => void) => {
    const s = this.of(chatKey);
    s.setVisible(true);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      s.setVisible(false);
      this.prune();
    };
  };

  /** Only these chats are open: the others' stores go once no panel shows them. */
  keep = (chatKeys: readonly string[]): void => {
    this.open = new Set(chatKeys);
    this.prune();
  };

  private prune = (): void => {
    const open = this.open;
    if (!open) return;
    for (const [k, s] of this.all) {
      if (open.has(k) || s.visible) continue;
      s.stop();
      this.all.delete(k);
    }
  };

  /** The window got the focus: every status on screen is asked again. */
  focused = (): void => {
    for (const s of this.all.values()) s.changed();
  };

  /** The machine's events reach its chats' stores (once per client). */
  listen = (machineId: string): void => {
    const api = this.deps.apiFor(machineId);
    if (!api || this.listening.has(api)) return;
    this.listening.add(api);
    const of = (sessionId: string): GitStatusStore | undefined =>
      this.all.get(`${machineId}/${sessionId}`);
    api.on('git.changed', (e) => of(e.sessionId)?.repoChanged());
    api.on('files.changed', (e) => of(e.sessionId)?.diskChanged());
    api.on('chat.items', (e) => {
      if (e.items.some(endsWriteTool)) of(e.sessionId)?.changed();
    });
    api.on('chat.status', (e) => {
      const s = of(e.sessionId);
      if (!s) return;
      const was = s.lastChatStatus;
      s.lastChatStatus = e.status;
      if (was === 'working' && e.status !== 'working') s.changed();
    });
    // Connected (again), its capabilities now known: every store of it shown asks.
    api.onOpen(() => {
      for (const s of this.all.values()) if (s.machineId === machineId) s.changed();
    });
  };
}

export const gitStatuses = new GitStatuses();

/**
 * Chat `chatKey`'s git status (`machineId/sessionId`), shared by every panel.
 * Throws on anything but a chat key.
 */
export const gitStatusFor = (chatKey: string): GitStatusStore => gitStatuses.of(chatKey);

/**
 * A panel showing chat `chatKey`'s git status opened; call the returned
 * function when it closes (again: nothing). In a component:
 * `$effect(() => markVisible(key))`.
 */
export const markVisible = (chatKey: string): (() => void) => gitStatuses.markVisible(chatKey);

/**
 * Wires the stores the way the app runs them: each chat's machine's client
 * (none while it is away), its `git` capability and name, the open tabs
 * (closed chats' stores go), and the window's focus.
 */
export const wireGit = (
  g: GitStatuses,
  d: {
    scopes: Pick<Scopes, 'get'>;
    machines: Pick<MachinesState, 'get' | 'onAdded'>;
    tabs?: Pick<TabsState, 'subscribe' | 'restored' | 'open'>;
    /** Where the focus is heard (the window; none in tests). */
    window?: Pick<Window, 'addEventListener'>;
  },
): void => {
  g.init({
    apiFor: (id) => (machineAway(d.machines, id) ? null : (d.scopes.get(id)?.api ?? null)),
    supports: (id) => {
      const m = d.machines.get(id);
      return m?.info ? supportsGit(m) : undefined;
    },
    machineName: (id) => machineNameOf(d.machines, id),
  });
  // A machine paired (or connected) after its chats' stores were made: heard from once its client is there.
  d.machines.onAdded((m) => queueMicrotask(() => g.listen(m.id)));
  const tabs = d.tabs;
  tabs?.subscribe(() => {
    if (tabs.restored) g.keep(tabs.open);
  });
  d.window?.addEventListener('focus', g.focused);
};
