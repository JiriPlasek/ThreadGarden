import type { BaselineSource } from '@threadgarden/protocol';
import { DiffDoc } from '../files/diff-doc.svelte';
import { FileDoc, type Ask, type Question } from '../files/file-doc.svelte';
import { FilesBrowser } from '../files/browser.svelte';
import { isPhone } from '../native';
import { moveBefore } from './strip-order';
import { supportsFiles, supportsFilesFormat } from '../projects';
import { quietly, type Api } from './api';
import { machineAway, type MachinesState } from './machines.svelte';
import { parseChatKey } from './refs';
import type { Scopes } from './scope';
import { SPLIT_MAX, type TabsState } from './tabs.svelte';

/** `uiState` key of every chat's own tabs (stored on the local service, like the chat tabs). */
export const WORKSPACES_KEY = 'workspaces';
/** A question the dialog asks: its confirm button, Cancel, and maybe a third answer. */
export type Choice = Question & { alternative?: string };
export type Answer = 'confirm' | 'alternative' | 'cancel';

/** The chat's own tab: always there, always first. */
export const CHAT_TAB = 'chat';
/** Saves wait this long after the last change (a drag moves a tab many times). */
const SAVE_DELAY_MS = 300;

/** A tab of a chat's own row: the chat itself, a file, or a diff of a file the chat changed. */
export type WorkspaceTab =
  | { id: typeof CHAT_TAB; kind: 'chat' }
  | { id: string; kind: 'file'; path: string }
  | { id: string; kind: 'diff'; path: string; source: BaselineSource };

/** A tab to open (its id follows from what it shows). */
export type NewTab =
  { kind: 'file'; path: string } | { kind: 'diff'; path: string; source: BaselineSource };

/**
 * Tabs side by side (2–3): their ids left to right (in tab order), each
 * pane's share of the width (fractions summing to 1), and the focused pane's
 * tab (the active one while the split is on screen).
 */
export type WorkspaceSplit = { tabs: string[]; sizes: number[]; focused: string };

type Stored = { tabs: NewTab[]; active: string; split: WorkspaceSplit | null };

const CHAT: WorkspaceTab = { id: CHAT_TAB, kind: 'chat' };

/** A tab's id: one tab per file, and one per diff of it. */
export const tabIdOf = (t: NewTab): string =>
  t.kind === 'file' ? `file:${t.path}` : `diff:${t.source}:${t.path}`;

const isSource = (v: unknown): v is BaselineSource => v === 'edited' || v === 'sinceStart';

/** A stored tab, or null when it isn't one (an older or damaged entry). */
const storedTab = (v: unknown): NewTab | null => {
  if (!v || typeof v !== 'object') return null;
  const t = v as Record<string, unknown>;
  if (typeof t.path !== 'string' || t.path === '') return null;
  if (t.kind === 'file') return { kind: 'file', path: t.path };
  if (t.kind === 'diff' && isSource(t.source))
    return { kind: 'diff', path: t.path, source: t.source };
  return null;
};

/** A split as stored (kept to the open tabs by `Workspace.restore`). */
const storedSplit = (v: unknown): WorkspaceSplit | null => {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  if (!Array.isArray(s.tabs) || !Array.isArray(s.sizes)) return null;
  const tabs = s.tabs.filter((x): x is string => typeof x === 'string');
  const sizes = s.sizes.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const focused = typeof s.focused === 'string' ? s.focused : '';
  return tabs.length === sizes.length && tabs.length >= 2 ? { tabs, sizes, focused } : null;
};

/** `sizes` as fractions summing to 1, or null unless they are `count` positive numbers. */
const fractions = (sizes: readonly number[], count: number): number[] | null => {
  if (sizes.length !== count || !sizes.every((x) => Number.isFinite(x) && x > 0)) return null;
  const sum = sizes.reduce((total, x) => total + x, 0);
  return sizes.map((x) => x / sum);
};

const equal = (count: number): number[] => Array.from({ length: count }, () => 1 / count);

/**
 * `s` without the panes of `gone`: each one's width goes to the pane on its
 * left (the first pane's to the right one), which also takes the focus if it
 * had it. Null when fewer than two panes are left.
 */
const withoutPanes = (s: WorkspaceSplit, gone: ReadonlySet<string>): WorkspaceSplit | null => {
  let { tabs, sizes, focused } = s;
  for (const id of s.tabs) {
    const at = tabs.indexOf(id);
    if (!gone.has(id) || at < 0) continue;
    if (tabs.length < 2) return null;
    const to = at > 0 ? at - 1 : 1;
    if (focused === id) focused = tabs[to]!;
    const from = sizes;
    sizes = from.map((x, i) => (i === to ? x + from[at]! : x)).filter((_, i) => i !== at);
    tabs = tabs.filter((_, i) => i !== at);
  }
  return tabs.length >= 2 ? { tabs, sizes, focused } : null;
};

/** "a.ts", "a.ts and b.ts", "a.ts, b.ts and 3 more". */
export const namesText = (names: string[]): string => {
  if (names.length <= 2) return names.join(' and ');
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
};

/**
 * One chat's own tabs (the second row): the chat first and fixed, then file
 * and diff tabs. The open files' edits live here, not in the view, so they
 * survive switching tabs and chats.
 */
export class Workspace {
  readonly key: string;
  tabs = $state<WorkspaceTab[]>([CHAT]);
  /** The tab in front: side by side, the focused pane's. */
  active = $state<string>(CHAT_TAB);
  /**
   * Tabs side by side, remembered. Paused (not shown) while chats are side by
   * side in the top row, and never shown on the phone: see `shownSplit`.
   */
  split = $state.raw<WorkspaceSplit | null>(null);
  /** Tabs picked with Ctrl/Cmd+click, in the order picked (not remembered). */
  selection = $state.raw<string[]>([]);

  private readonly docs = new Map<string, FileDoc>();
  private readonly diffs = new Map<string, DiffDoc>();
  private browser: FilesBrowser | null = null;
  /** The paths last sent in `files.watch`. */
  watched: string[] = [];

  constructor(
    key: string,
    private readonly owner: WorkspacesState,
  ) {
    this.key = key;
  }

  get machineId(): string {
    return parseChatKey(this.key)?.machineId ?? '';
  }

  get sessionId(): string {
    return parseChatKey(this.key)?.sessionId ?? this.key;
  }

  /** The Files panel's tree and changes for this chat. */
  get files(): FilesBrowser {
    return (this.browser ??= new FilesBrowser({
      api: () => this.owner.apiFor(this.machineId),
      sessionId: this.sessionId,
    }));
  }

  /**
   * The split waits: chats are side by side in the top row (one level of
   * split at a time), or this is the phone. The tab row then shows one tab at
   * a time, and the split comes back as it was (`resume`).
   */
  get paused(): boolean {
    return this.owner.paused();
  }

  /** The split on screen: null while there is none or it is paused. */
  get shownSplit(): WorkspaceSplit | null {
    return this.paused ? null : this.split;
  }

  /**
   * Opens a tab (or focuses the one showing the same thing) and returns its
   * id. Side by side, a tab not in the split opens in the focused pane.
   */
  open = (tab: NewTab): string => {
    const id = tabIdOf(tab);
    if (!this.tabs.some((t) => t.id === id)) {
      this.add(tab);
      this.tabs = [...this.tabs, { id, ...tab }];
    }
    this.show(id);
    this.owner.changed(this);
    return id;
  };

  /**
   * Shows a tab. Side by side, a tab in the split takes the focus and one
   * outside it replaces the focused pane's tab. Clears the selection.
   */
  activate = (id: string): void => {
    if (!this.tabs.some((t) => t.id === id)) return;
    if (this.selection.length > 0) this.selection = [];
    else if (this.active === id) return;
    this.show(id);
    this.owner.changed(this, { watch: false });
  };

  // ── side by side ────────────────────────────────────────────────────────

  /**
   * Ctrl/Cmd+click on a tab: adds it to the selection or takes it out. A
   * selection starts from what is on screen (the active tab, or the tabs side
   * by side), so one Ctrl+click on another tab picks two. While the split is
   * paused it is a plain click.
   */
  toggleSelect = (id: string): void => {
    if (!this.tabs.some((t) => t.id === id)) return;
    if (this.paused) return this.activate(id);
    const start = this.selection.length === 0;
    const base = start ? this.onScreen() : this.selection;
    if (start && base.length === 1 && base[0] === id) this.selection = [id];
    else if (base.includes(id)) this.selection = base.filter((x) => x !== id);
    else this.selection = [...base, id];
  };

  clearSelection = (): void => {
    if (this.selection.length > 0) this.selection = [];
  };

  /** Two or three tabs are selected: "Side by side" can show them. */
  get canSideBySide(): boolean {
    return !this.paused && this.selection.length >= 2 && this.selection.length <= SPLIT_MAX;
  }

  /**
   * The tabs a tab's "Side by side" (its right-click menu) would show: the
   * selection when the tab is in it, else the tabs on screen and this one.
   */
  sideBySideWith = (id: string): string[] => {
    if (this.selection.length >= 2 && this.selection.includes(id)) return this.selection;
    const base = this.onScreen();
    return base.includes(id) ? base : [...base, id];
  };

  /**
   * Shows 2–3 open tabs (the selection by default) side by side, in tab
   * order, equally wide. The active tab keeps the focus when it is among them.
   */
  sideBySide = (ids: readonly string[] = this.selection): void => {
    if (this.paused) return;
    const wanted = new Set(ids);
    const picked = this.tabs.map((t) => t.id).filter((id) => wanted.has(id));
    if (picked.length !== wanted.size || picked.length < 2 || picked.length > SPLIT_MAX) return;
    const focused = picked.includes(this.active) ? this.active : picked[0]!;
    this.split = { tabs: picked, sizes: equal(picked.length), focused };
    this.selection = [];
    this.active = focused;
    this.owner.changed(this, { watch: false });
  };

  /** Back to one tab: the focused pane's. */
  unsplit = (): void => {
    const s = this.split;
    if (!s) return;
    this.split = null;
    if (!this.paused) this.active = s.focused;
    this.owner.changed(this, { watch: false });
  };

  /** The panes' new widths (made fractions; ignored unless one positive number per pane). */
  setSplitSizes = (sizes: readonly number[]): void => {
    const s = this.split;
    const next = s ? fractions(sizes, s.tabs.length) : null;
    if (!s || !next || next.every((x, i) => x === s.sizes[i])) return;
    this.split = { ...s, sizes: next };
    this.owner.changed(this, { watch: false });
  };

  /**
   * The split is on screen again (the chats in the top row went back to
   * one): the tab shown meanwhile is the focused pane's, taking that pane's
   * place when it is not in the split.
   */
  resume = (): void => {
    const s = this.split;
    if (!s || this.paused || s.focused === this.active) return;
    if (!this.tabs.some((t) => t.id === this.active)) return;
    this.show(this.active);
    this.owner.changed(this, { watch: false });
  };

  /** The tabs on screen: those side by side, else the active one. */
  private onScreen = (): string[] => this.shownSplit?.tabs ?? [this.active];

  /** Shows `id`; side by side, in the focused pane (see `activate`). */
  private show = (id: string): void => {
    const s = this.shownSplit;
    if (s) {
      const tabs = s.tabs.includes(id) ? s.tabs : s.tabs.map((t) => (t === s.focused ? id : t));
      this.split = this.inTabOrder({ ...s, tabs, focused: id });
    }
    this.active = id;
  };

  /** `s` with its panes in the order of their tabs, each keeping its width. */
  private inTabOrder = (s: WorkspaceSplit): WorkspaceSplit => {
    const ids = this.tabs.map((t) => t.id);
    const at = (id: string): number => ids.indexOf(id);
    const order = s.tabs.map((_, i) => i).sort((a, b) => at(s.tabs[a]!) - at(s.tabs[b]!));
    if (order.every((x, i) => x === i)) return s;
    return { ...s, tabs: order.map((i) => s.tabs[i]!), sizes: order.map((i) => s.sizes[i]!) };
  };

  /**
   * A stored split kept to the open tabs, once each, at most three, in tab
   * order; its focused pane the stored one, else the active tab's, else the first.
   */
  private checkedSplit = (s: WorkspaceSplit | null): WorkspaceSplit | null => {
    if (!s) return null;
    const open = new Set(this.tabs.map((t) => t.id));
    const panes: { id: string; size: number }[] = [];
    s.tabs.forEach((id, i) => {
      if (open.has(id) && !panes.some((p) => p.id === id)) panes.push({ id, size: s.sizes[i]! });
    });
    const kept = panes.slice(0, SPLIT_MAX);
    const sizes = fractions(
      kept.map((p) => p.size),
      kept.length,
    );
    if (kept.length < 2 || !sizes) return null;
    const tabs = kept.map((p) => p.id);
    const focused = tabs.includes(s.focused)
      ? s.focused
      : tabs.includes(this.active)
        ? this.active
        : tabs[0]!;
    return this.inTabOrder({ tabs, sizes, focused });
  };

  /** Closes a tab, asking first when it has unsaved edits; false when it stays. */
  close = (id: string): Promise<boolean> => this.closeMany([id]);

  /** Every tab but `id` (and the chat) closes. */
  closeOthers = (id: string): Promise<boolean> =>
    this.closeMany(this.tabs.filter((t) => t.id !== id).map((t) => t.id));

  /** The tabs after `id` close. */
  closeToRight = (id: string): Promise<boolean> => {
    const i = this.tabs.findIndex((t) => t.id === id);
    return i < 0 ? Promise.resolve(false) : this.closeMany(this.tabs.slice(i + 1).map((t) => t.id));
  };

  /** Moves a tab to just before `before` (null: to the end). The chat tab stays first. */
  move = (id: string, before: string | null): void => {
    if (id === CHAT_TAB) return;
    const ids = this.tabs.map((t) => t.id);
    const next = moveBefore(ids, id, before === CHAT_TAB ? (ids[1] ?? null) : before);
    if (next === ids) return;
    const byId = new Map(this.tabs.map((t) => [t.id, t]));
    this.tabs = next.map((x) => byId.get(x)!);
    if (this.split) this.split = this.inTabOrder(this.split);
    this.owner.changed(this, { watch: false });
  };

  /** The tab has unsaved edits. */
  dirty = (id: string): boolean => this.docs.get(id)?.dirty === true;

  /** A file tab's file. */
  doc = (id: string): FileDoc | undefined => this.docs.get(id);

  /** A diff tab's diff. */
  diff = (id: string): DiffDoc | undefined => this.diffs.get(id);

  /** The open files with unsaved edits. */
  unsaved = (): FileDoc[] => [...this.docs.values()].filter((d) => d.dirty);

  /** The paths the open tabs show, once each. */
  paths = (): string[] => [
    ...new Set(this.tabs.flatMap((t) => (t.kind === 'chat' ? [] : [t.path]))),
  ];

  /** The tabs whose file changed on disk. */
  diskChanged = (path: string, version: string | null): void => {
    for (const t of this.tabs) {
      if (t.kind === 'chat' || t.path !== path) continue;
      if (t.kind === 'file') this.docs.get(t.id)?.diskChanged(version);
      else void this.diffs.get(t.id)?.reloadCurrent();
    }
  };

  /**
   * Adds stored tabs to these (a chat moved where it already had tabs): the
   * tabs here stay, with their edits; the others come after, and the stored
   * active tab is shown.
   */
  adopt = (s: Stored): void => {
    const tabs = [...this.tabs];
    for (const t of s.tabs) {
      const id = tabIdOf(t);
      if (tabs.some((x) => x.id === id)) continue;
      this.add(t);
      tabs.push({ id, ...t });
    }
    this.tabs = tabs;
    if (tabs.some((t) => t.id === s.active)) this.active = s.active;
    this.split ??= this.checkedSplit(s.split);
    this.resume();
  };

  /** Restores stored tabs (no save). */
  restore = (s: Stored): void => {
    const tabs: WorkspaceTab[] = [CHAT];
    for (const t of s.tabs) {
      const id = tabIdOf(t);
      if (tabs.some((x) => x.id === id)) continue;
      this.add(t);
      tabs.push({ id, ...t });
    }
    this.tabs = tabs;
    this.active = tabs.some((t) => t.id === s.active) ? s.active : CHAT_TAB;
    this.split = this.checkedSplit(s.split);
  };

  /** What is stored; null when only the chat tab is open. */
  stored = (): Stored | null =>
    this.tabs.length <= 1 && this.split === null
      ? null
      : {
          tabs: this.tabs.flatMap((t): NewTab[] =>
            t.kind === 'file'
              ? [{ kind: 'file', path: t.path }]
              : t.kind === 'diff'
                ? [{ kind: 'diff', path: t.path, source: t.source }]
                : [],
          ),
          active: this.active,
          split: this.split,
        };

  private add = (t: NewTab): void => {
    const id = tabIdOf(t);
    const api = () => this.owner.apiFor(this.machineId);
    if (t.kind === 'file') {
      this.docs.set(
        id,
        new FileDoc({
          api,
          sessionId: this.sessionId,
          path: t.path,
          ask: this.owner.ask,
          canFormat: () => this.owner.formats(this.machineId),
          formatOnSave: this.owner.formatOnSave,
        }),
      );
    } else {
      this.diffs.set(
        id,
        new DiffDoc({ api, sessionId: this.sessionId, path: t.path, source: t.source }),
      );
    }
  };

  private closeMany = async (ids: string[]): Promise<boolean> => {
    const closing = ids.filter((id) => id !== CHAT_TAB && this.tabs.some((t) => t.id === id));
    if (closing.length === 0) return false;
    const unsaved = closing.map((id) => this.docs.get(id)).filter((d) => d?.dirty) as FileDoc[];
    if (unsaved.length > 0 && !(await this.owner.confirmDiscard(unsaved))) return false;
    const gone = new Set(closing);
    const at = this.tabs.findIndex((t) => t.id === this.active);
    const kept = this.tabs.filter((t) => !gone.has(t.id));
    const shown = this.shownSplit;
    // Their panes go; a pane's width goes to its neighbour.
    const split = this.split ? withoutPanes(this.split, gone) : null;
    const panesLeft = shown?.tabs.filter((t) => !gone.has(t)) ?? [];
    if (gone.has(this.active)) {
      if (shown?.tabs.includes(this.active) && panesLeft.length > 0) {
        // Side by side, the neighbouring pane comes forward (the last one: alone).
        this.active = split?.focused ?? panesLeft[0]!;
      } else {
        // The neighbour to the right, else to the left (the chat at worst).
        const right = this.tabs.slice(at + 1).find((t) => !gone.has(t.id));
        const left = this.tabs
          .slice(0, at)
          .reverse()
          .find((t) => !gone.has(t.id));
        this.active = (right ?? left ?? CHAT).id;
      }
    }
    this.tabs = kept;
    this.split = split;
    this.selection = this.selection.filter((id) => !gone.has(id));
    for (const id of closing) {
      this.docs.delete(id);
      this.diffs.delete(id);
    }
    this.owner.changed(this);
    return true;
  };
}

export type WorkspacesOptions = {
  /** The client of a chat's machine; null while it isn't connected. */
  apiFor: (machineId: string) => Api | null;
  /**
   * The machine's client even while it is away, to hear it connect (default:
   * `apiFor`); null when there is none yet.
   */
  clientFor?: (machineId: string) => Api | null;
  /** The machine serves `files.*` (protocol 17). */
  supports?: (machineId: string) => boolean;
  /** The machine formats files (`files-format`); default: no. */
  formats?: (machineId: string) => boolean;
  /** Saving formats first (the setting); default: yes. */
  formatOnSave?: () => boolean;
  /** How a question is asked; default: the app's dialog (`question`). */
  ask?: Ask;
  saveDelayMs?: number;
  /** Chats' own splits wait (chats side by side in the top row, or the phone). */
  paused?: () => boolean;
};

/**
 * Every open chat's own tabs (the second row), remembered per chat on the
 * local service (`uiState`), and dropped with the chat's tab. Watches the
 * files the tabs show (`files.watch`) and hands each change on disk
 * (`files.changed`) to them.
 */
export class WorkspacesState {
  restored = $state(false);
  /** The question on screen (an unsaved-edits confirmation), answered by `answer`. */
  question = $state<Choice | null>(null);

  private readonly all = new Map<string, Workspace>();
  private local: Api | null = null;
  private opts: WorkspacesOptions = { apiFor: () => null };
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listening = new WeakSet<Api>();
  private pendingAnswer: ((a: Answer) => void) | null = null;

  init = (local: Api, opts: WorkspacesOptions): void => {
    this.local = local;
    this.opts = opts;
  };

  apiFor = (machineId: string): Api | null => this.opts.apiFor(machineId);

  /** The machine formats files (format on save, Shift+Alt+F). */
  formats = (machineId: string): boolean => this.opts.formats?.(machineId) ?? false;

  /** Saving a file formats it first. */
  formatOnSave = (): boolean => this.opts.formatOnSave?.() ?? true;

  /** Chats' own splits wait (see `Workspace.paused`). */
  paused = (): boolean => this.opts.paused?.() ?? false;

  /**
   * Follows the pause: while paused, the chats' picks are dropped (no button
   * to use them); else their splits are on screen again, each taking the tab
   * shown meanwhile. Idempotent: called on every change of the top row.
   */
  resume = (): void => {
    const paused = this.paused();
    for (const w of this.all.values()) {
      if (paused) w.clearSelection();
      else w.resume();
    }
  };

  /** Asks the user (the dialog, or the injected `ask`). */
  ask: Ask = (q) => (this.opts.ask ? this.opts.ask(q) : this.pose(q).then((a) => a === 'confirm'));

  /** Asks with a third answer (`alternative`, beside the confirm button and Cancel). */
  choose = (q: Choice): Promise<Answer> => this.pose(q);

  private pose = (q: Choice): Promise<Answer> => {
    this.pendingAnswer?.('cancel');
    this.question = q;
    return new Promise((resolve) => (this.pendingAnswer = resolve));
  };

  /** The dialog's answer to `question`: its confirm button (true), Cancel (false) or the alternative. */
  answer = (a: boolean | 'alternative'): void => {
    const resolve = this.pendingAnswer;
    this.pendingAnswer = null;
    this.question = null;
    resolve?.(a === true ? 'confirm' : a === false ? 'cancel' : 'alternative');
  };

  /**
   * Before a chat moves to another machine: its unsaved files are saved
   * (where they are), or dropped, as the user says; false: Cancel, or a save
   * that didn't go through (its tab says why).
   */
  beforeMove = (chatKey: string, machineName: string): true | Promise<boolean> => {
    const docs = this.all.get(chatKey)?.unsaved() ?? [];
    return docs.length === 0 || this.saveBeforeMove(docs, machineName);
  };

  private saveBeforeMove = async (docs: FileDoc[], machineName: string): Promise<boolean> => {
    const names = docs.map((d) => d.name);
    const answer = await this.choose({
      title:
        docs.length === 1
          ? `Save ${names[0]} before moving?`
          : `Save ${docs.length} files before moving?`,
      description: `Your changes to ${namesText(names)} aren't saved. Saving writes them on ${machineName}; moving without saving drops them.`,
      confirmLabel: 'Save and move',
      alternative: 'Move without saving',
    });
    if (answer === 'cancel') return false;
    if (answer === 'alternative') return true;
    for (const d of docs) if (!(await d.save())) return false;
    return true;
  };

  /** "Close without saving?" for these files; true to go ahead. */
  confirmDiscard = (docs: FileDoc[]): Promise<boolean> => {
    const names = docs.map((d) => d.name);
    return this.ask({
      title:
        docs.length === 1
          ? `Close ${names[0]} without saving?`
          : `Close ${docs.length} files without saving?`,
      description: `Your changes to ${namesText(names)} will be lost.`,
      confirmLabel: 'Close without saving',
      destructive: true,
    });
  };

  /**
   * Before chat tabs close (`TabsState`'s guard): true when none of their
   * files has unsaved edits, else the user's answer.
   */
  guardChats = (chatKeys: string[]): boolean | Promise<boolean> => {
    const docs = this.unsaved(chatKeys);
    if (docs.length === 0) return true;
    return this.ask({
      title:
        chatKeys.length === 1
          ? 'Close this chat with unsaved files?'
          : 'Close these chats with unsaved files?',
      description: `Your changes to ${namesText(docs.map((d) => d.name))} will be lost.`,
      confirmLabel: 'Close without saving',
      destructive: true,
    });
  };

  /** A chat's workspace (made on first use). */
  of = (chatKey: string): Workspace => {
    let w = this.all.get(chatKey);
    if (!w) {
      w = new Workspace(chatKey, this);
      this.all.set(chatKey, w);
    }
    this.listen(w.machineId);
    return w;
  };

  /** A chat's workspace when it has one (none made). */
  find = (chatKey: string): Workspace | undefined => this.all.get(chatKey);

  /** The chats (by key) whose files have unsaved edits, those files. */
  unsaved = (chatKeys: readonly string[]): FileDoc[] =>
    chatKeys.flatMap((k) => this.all.get(k)?.unsaved() ?? []);

  /** Every open file with unsaved edits. */
  anyUnsaved = (): boolean => [...this.all.values()].some((w) => w.unsaved().length > 0);

  /** The names of the files with unsaved edits, every chat's. */
  unsavedNames = (): string[] =>
    [...this.all.values()].flatMap((w) => w.unsaved().map((d) => d.name));

  /**
   * Before the app quits (the tray's Quit) or restarts to update: true at once
   * when nothing is unsaved, else the user's answer.
   */
  confirmQuit = (reason: 'quit' | 'update' = 'quit'): true | Promise<boolean> => {
    const names = this.unsavedNames();
    if (names.length === 0) return true;
    const lost = `Your changes to ${namesText(names)} will be lost.`;
    return this.ask(
      reason === 'quit'
        ? {
            title: 'Quit with unsaved files?',
            description: lost,
            confirmLabel: 'Quit without saving',
            destructive: true,
          }
        : {
            title: 'Update with unsaved files?',
            description: `Threadgarden restarts to update. ${lost}`,
            confirmLabel: 'Update without saving',
            destructive: true,
          },
    );
  };

  /** Keeps the workspaces of these chats only (the others' tabs closed). */
  keep = (chatKeys: readonly string[]): void => {
    const keys = new Set(chatKeys);
    let dropped = false;
    for (const [k, w] of this.all) {
      if (keys.has(k)) continue;
      if (w.watched.length > 0) this.sendWatch(w, []);
      this.all.delete(k);
      this.statuses.delete(k);
      dropped = true;
    }
    if (dropped) this.scheduleSave();
  };

  /** The chat `from` is now `to` (moved to another machine): its tabs follow. */
  retarget = (from: string, to: string): void => {
    const w = this.all.get(from);
    if (!w || from === to) return;
    const s = w.stored();
    this.all.delete(from);
    this.statuses.delete(from);
    if (s) {
      // Tabs it already has there stay (with their edits); the new machine is
      // told which files to watch (the old one let go with the move).
      const there = this.all.get(to);
      const moved = there ?? this.of(to);
      if (there) there.adopt(s);
      else moved.restore(s);
      this.syncWatch(moved);
    }
    this.scheduleSave();
  };

  restore = async (): Promise<void> => {
    if (!this.local) return;
    try {
      const { value } = await this.local.request('uiState.get', { key: WORKSPACES_KEY });
      if (value && typeof value === 'object') {
        for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
          if (!parseChatKey(key) || !raw || typeof raw !== 'object') continue;
          const r = raw as Record<string, unknown>;
          const tabs = Array.isArray(r.tabs)
            ? r.tabs.map(storedTab).filter((t): t is NewTab => t !== null)
            : [];
          if (tabs.length === 0) continue;
          const w = this.of(key);
          w.restore({
            tabs,
            active: typeof r.active === 'string' ? r.active : CHAT_TAB,
            split: storedSplit(r.split),
          });
          this.syncWatch(w);
        }
      }
    } catch {
      // No file tabs: they are a convenience.
    }
    this.restored = true;
    this.resume();
  };

  /**
   * Registers the machine's change notices, and sends the watch again when
   * the service may have let go of it: after a reconnect, and when a chat
   * ended, was archived or came back, or is live again (the service drops a
   * chat's watches then).
   */
  listen = (machineId: string): void => {
    const api = (this.opts.clientFor ?? this.opts.apiFor)(machineId);
    if (!api || this.listening.has(api)) return;
    this.listening.add(api);
    api.on('files.changed', (e) => {
      this.all.get(`${machineId}/${e.sessionId}`)?.diskChanged(e.path, e.version);
    });
    // Connected (again): every open file there is watched, whatever was said before.
    api.onOpen(() => {
      for (const w of this.all.values()) {
        if (w.machineId === machineId && (w.watched.length > 0 || w.paths().length > 0))
          this.syncWatch(w, true);
      }
    });
    api.on('sessions.changed', (e) => {
      for (const id of e.sessionIds) this.rewatch(`${machineId}/${id}`);
    });
    api.on('chat.status', (e) => {
      const key = `${machineId}/${e.sessionId}`;
      if (!this.all.has(key)) return;
      const was = this.statuses.get(key);
      this.statuses.set(key, e.status);
      if (e.status === 'working' && was !== 'working') this.rewatch(key);
    });
  };

  /** By chat key: the last `chat.status` heard (a chat live again starts working). */
  private readonly statuses = new Map<string, string>();
  /** Chats whose watch goes again at the end of this task (one `files.watch` each). */
  private readonly rewatching = new Set<string>();

  private rewatch = (chatKey: string): void => {
    if (!this.all.get(chatKey)?.watched.length) return;
    if (this.rewatching.size === 0) {
      queueMicrotask(() => {
        const keys = [...this.rewatching];
        this.rewatching.clear();
        for (const k of keys) {
          const w = this.all.get(k);
          if (w && w.watched.length > 0) this.sendWatch(w, w.watched);
        }
      });
    }
    this.rewatching.add(chatKey);
  };

  /** A machine's client may be there now: its open files are watched (it connected already) or will be. */
  listenFor = (machineId: string): void => {
    this.listen(machineId);
    for (const w of this.all.values()) if (w.machineId === machineId) this.syncWatch(w);
  };

  /** A workspace's tabs changed: saved, and the files it watches follow. */
  changed = (w: Workspace, o: { watch?: boolean } = {}): void => {
    if (o.watch !== false) this.syncWatch(w);
    this.scheduleSave();
  };

  /** Sends `files.watch` when the paths the tabs show changed (or `force`). */
  syncWatch = (w: Workspace, force = false): void => {
    const paths = w.paths();
    if (!force && paths.length === w.watched.length && paths.every((p, i) => p === w.watched[i]))
      return;
    this.sendWatch(w, paths);
  };

  /** Sends `files.watch`; not recorded as said unless it went (the machine away: once it connects). */
  private sendWatch = (w: Workspace, paths: string[]): void => {
    this.listen(w.machineId);
    if (this.opts.supports && !this.opts.supports(w.machineId)) return;
    const api = this.opts.apiFor(w.machineId);
    if (!api) return;
    w.watched = paths;
    quietly(api.request('files.watch', { sessionId: w.sessionId, paths }));
  };

  private scheduleSave = (): void => {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(this.save, this.opts.saveDelayMs ?? SAVE_DELAY_MS);
  };

  /** Saves at once what waits for the delay (the page is going away). */
  flush = (): void => {
    if (this.saveTimer !== undefined) this.save();
  };

  private save = (): void => {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.local) return;
    const value: Record<string, Stored> = {};
    for (const [k, w] of this.all) {
      const s = w.stored();
      if (s) value[k] = s;
    }
    quietly(this.local.request('uiState.set', { key: WORKSPACES_KEY, value }));
  };
}

/**
 * Wires the workspaces the way the app runs them: each chat's files on its
 * machine (none while it is away), closing a chat tab asks about its unsaved
 * files, and a closed chat's tabs are forgotten.
 */
export const wireWorkspaces = (
  w: WorkspacesState,
  d: {
    local: Api;
    tabs: TabsState;
    scopes: Pick<Scopes, 'get'>;
    machines: Pick<MachinesState, 'get' | 'onAdded'>;
    /** "Format files on save" (on without it). */
    settings?: { readonly formatOnSave: boolean };
  },
): void => {
  w.init(d.local, {
    apiFor: (id) => (machineAway(d.machines, id) ? null : (d.scopes.get(id)?.api ?? null)),
    clientFor: (id) => d.scopes.get(id)?.api ?? null,
    supports: (id) => supportsFiles(d.machines.get(id)),
    formats: (id) => supportsFilesFormat(d.machines.get(id)),
    formatOnSave: () => d.settings?.formatOnSave ?? true,
    // One level of split at a time, and none on the phone. Chats side by side
    // but too narrow show one chat alone: its own split is back then.
    paused: () => isPhone || (d.tabs.split !== null && d.tabs.splitFits),
  });
  // A machine paired (or listed) after its chats' tabs came back: heard from once its client is there.
  d.machines.onAdded((m) => queueMicrotask(() => w.listenFor(m.id)));
  d.tabs.setGuard(w.guardChats, w.retarget);
  d.tabs.subscribe(() => {
    if (d.tabs.restored && w.restored) w.keep(d.tabs.open);
    // Chats side by side: their own picks go; back to one chat: their splits come back.
    w.resume();
  });
};

export const workspaces = new WorkspacesState();
