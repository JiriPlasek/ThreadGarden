import { SvelteMap } from 'svelte/reactivity';
import { quietly, type Api } from './api';
import type { DropTarget } from '../layout/tab-drag.svelte';
import {
  checkedLayout,
  fractions,
  GROUPS_MAX,
  LayoutState,
  storedLayout,
  type Edge,
  type Group,
  type StoredLayout,
} from './layout.svelte';
import { chatKey, LOCAL_FALLBACK_ID, parseChatKey, type ChatRef } from './refs';
import { TabColors } from './tab-colors.svelte';

export const TABS_KEY = 'tabs';

/**
 * The Analytics view's tab (v1.3): not a chat, not remembered. No chat key
 * has this form (keys contain a `/`).
 */
export const ANALYTICS_TAB = 'analytics';

/** These desktop views have no machine/session key and never enter the agent session stores. */
export const CHATGPT_TAB = 'chatgpt';

export const isUtilityTab = (id: string): boolean => id === ANALYTICS_TAB || id === CHATGPT_TAB;

/** A tab of the main pane: an agent chat (by chat key) or a desktop view. */
export type TopTab = { id: string };
/** One coordinator's open child chats, all on the same machine. */
type ThreadGroup = { open: string[]; selected: string | null };

const isChat = (id: string): boolean => !isUtilityTab(id);

/**
 * Stored on the local service (the layout belongs to this desktop): the chat
 * keys in reading order and the focused group's active chat (what builds
 * before editor groups read), and the groups themselves.
 */
type Persisted = {
  open: string[];
  active: string | null;
  threads?: Record<string, ThreadGroup>;
  layout?: StoredLayout;
  focused?: string;
};

/**
 * One machine's view of the tabs: the session ids of its open tabs, and of the
 * active tab when that one is on this machine. What a scope's stores need.
 */
export type MachineTabs = {
  readonly open: string[];
  readonly active: string | null;
  /** The session ids of its chats on screen: each shown group's active one. */
  readonly shown: string[];
  openTab(sessionId: string): void;
};

export type TabsOptions = {
  /** This PC's machine id (known after the local service's first `hello`). */
  localMachineId?: () => string;
};

/**
 * Asked before chat tabs close: true to go ahead at once, or a promise of the
 * user's answer (their file tabs hold unsaved edits).
 */
export type CloseGuard = (keys: string[]) => boolean | Promise<boolean>;

/**
 * The main pane's tabs in editor groups (editor groups spec §1): each group
 * has its own tab row, one group has the focus, and a chat's tab is in one
 * group at a time. Never more than one group on the phone (it has no tab row).
 */
export class TabsState {
  readonly layout: LayoutState<TopTab>;
  private readonly threads = new SvelteMap<string, ThreadGroup>();
  /** The colours given to chats' tabs, open or not. */
  readonly colors = new TabColors();
  restored = $state(false);

  /** The chat that was in front when the Analytics tab opened over it: it comes back after. */
  private behindAnalytics: string | null = null;
  private api: Api | null = null;
  private localId: () => string = () => LOCAL_FALLBACK_ID;
  private readonly subscribers = new Set<() => void>();
  private guard: CloseGuard | null = null;
  private retargeted: ((from: string, to: string) => void) | null = null;
  /** Changes made while restoring: neither saved nor told. */
  private quiet = false;

  constructor() {
    this.layout = new LayoutState<TopTab>({ onChange: (persist) => this.changed(persist) });
  }

  init = (api: Api, opts: TabsOptions = {}): void => {
    this.api = api;
    if (opts.localMachineId) this.localId = opts.localMachineId;
    this.colors.init(api, this.storedKey);
  };

  /**
   * What closing chat tabs asks first (unsaved file edits), and who hears of a
   * chat that moved to another machine (its file tabs follow it).
   */
  setGuard = (guard: CloseGuard, onRetarget?: (from: string, to: string) => void): void => {
    this.guard = guard;
    this.retargeted = onRetarget ?? null;
  };

  /** This PC's machine id (`'local'` until the local service said). */
  localMachineId = (): string => this.localId();

  /** Called after the set of open tabs, the groups or the focus changed. */
  subscribe = (cb: () => void): (() => void) => {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  };

  private get topKeys(): string[] {
    return this.layout.tabs.map((t) => t.id).filter(isChat);
  }

  /** Include child chats so they keep their workspaces, unsaved edits and drafts. */
  get open(): string[] {
    return this.topKeys.flatMap((id) => [id, ...this.childrenOf(id)]);
  }

  childrenOf = (key: string): readonly string[] => this.threads.get(key)?.open ?? [];

  coordinatorOf = (key: string): string | undefined => {
    for (const [parent, group] of this.threads) if (group.open.includes(key)) return parent;
    return undefined;
  };

  /** The conversation in front, which receives shortcuts and read receipts. */
  displayed = (top: string): string => this.threads.get(top)?.selected ?? top;

  /**
   * The focused group's active chat: "the chat" for shortcuts and the window
   * title. Null when that group shows none (it is empty, or shows Analytics).
   */
  get active(): string | null {
    const id = this.layout.active;
    return id !== null && isChat(id) ? this.displayed(id) : null;
  }

  /** The Analytics tab is open (in some group). */
  get analyticsOpen(): boolean {
    return this.layout.has(ANALYTICS_TAB);
  }

  /** The focused group shows the Analytics view. */
  get analyticsShown(): boolean {
    return this.layout.active === ANALYTICS_TAB;
  }

  /**
   * The chats on screen: each shown group's active chat (only the focused
   * group's while they don't all fit).
   */
  get shown(): string[] {
    return this.layout.shownGroups
      .map((g) => g.active)
      .filter((id) => id !== '' && isChat(id))
      .map(this.displayed);
  }

  /** Whether a chat is on screen. */
  isShown = (key: string): boolean => this.shown.includes(key);

  /**
   * The chat is on screen in a group that is not the focused one: shortcuts
   * that act on "the chat" leave it to the focused group's.
   */
  inUnfocusedPane = (chat: ChatRef | string): boolean => {
    const key = this.keyOf(chat);
    const top = this.coordinatorOf(key) ?? key;
    const g = this.layout.groupOf(top);
    return g !== null && g !== this.layout.focused && this.layout.group(g)?.active === top;
  };

  /** The id of the group holding a chat's tab (or the Analytics tab). */
  groupOf = (id: string): string | null => this.layout.groupOf(this.coordinatorOf(id) ?? id);

  /**
   * The key of a chat. A string is taken as a chat key when it is one, else
   * (until every caller passes a `ChatRef`) as a session id on This PC.
   */
  keyOf = (chat: ChatRef | string): string =>
    typeof chat !== 'string'
      ? chatKey(chat)
      : isUtilityTab(chat) || parseChatKey(chat)
        ? chat
        : chatKey({ machineId: this.localMachineId(), sessionId: chat });

  /** The tabs as `machineId` sees them (`machineId` is read on every use: This PC's is learnt late). */
  on = (machineId: () => string): MachineTabs => {
    const sessionIdOn = (key: string | null): string | null => {
      const ref = key === null ? null : parseChatKey(key);
      return ref && ref.machineId === machineId() ? ref.sessionId : null;
    };
    const ids = (keys: string[]): string[] =>
      keys.map(sessionIdOn).filter((id): id is string => id !== null);
    const open = (): string[] => ids(this.open);
    const active = (): string | null => sessionIdOn(this.active);
    const shown = (): string[] => ids(this.shown);
    return {
      get open() {
        return open();
      },
      get active() {
        return active();
      },
      get shown() {
        return shown();
      },
      openTab: (sessionId) => this.openTab({ machineId: machineId(), sessionId }),
    };
  };

  /**
   * Loads the persisted layout from the service (`uiState`). Entries stored
   * before remote machines (bare session ids), and keys made while This PC's id
   * was not known (`local/…`), are This PC's. A layout from before editor
   * groups (#116's chats side by side) becomes a row of groups.
   */
  restore = async (): Promise<void> => {
    if (!this.api) return;
    const colors = this.colors.restore();
    try {
      const { value } = await this.api.request('uiState.get', { key: TABS_KEY });
      const v = value as Partial<Persisted> & { split?: unknown };
      if (v && Array.isArray(v.open)) {
        const keys = [
          ...new Set(v.open.filter((x): x is string => typeof x === 'string').map(this.storedKey)),
        ];
        const active = typeof v.active === 'string' ? this.storedKey(v.active) : null;
        const stored = v.layout
          ? { layout: v.layout, focused: v.focused }
          : migrateSplit(keys, active, v.split, this.storedKey);
        const tabOf = (id: string): TopTab | null => {
          const key = this.storedKey(id);
          return parseChatKey(key) ? { id: key } : null;
        };
        // A layout that can't be read keeps the listed tabs, in one group.
        const checked = checkedLayout(stored.layout, tabOf);
        const root =
          checked ?? checkedLayout(migrateSplit(keys, active, null, this.storedKey).layout, tabOf);
        if (root) {
          const was = checked && typeof stored.focused === 'string' ? stored.focused : undefined;
          this.layout.set(root, was);
          // A chat listed but in no group (an older build changed the list): the focused group's.
          this.quiet = true;
          const focused = this.layout.focused;
          for (const key of keys)
            if (!this.layout.has(key))
              this.layout.open({ id: key }, { group: focused, background: true });
          this.quiet = false;
          this.restoreThreads(v.threads);
        }
      }
    } catch {
      // Start with no tabs; the layout is a convenience.
    }
    await colors;
    this.restored = true;
    this.changed(false);
  };

  private restoreThreads = (stored: Persisted['threads']): void => {
    this.threads.clear();
    if (!stored || typeof stored !== 'object') return;
    const taken = new Set(this.topKeys);
    for (const [key, group] of Object.entries(stored)) {
      const top = this.storedKey(key);
      const parent = parseChatKey(top);
      if (!parent || !this.layout.has(top) || !Array.isArray(group?.open)) continue;
      const open: string[] = [];
      for (const entry of group.open) {
        if (typeof entry !== 'string') continue;
        const child = this.storedKey(entry);
        if (taken.has(child) || parseChatKey(child)?.machineId !== parent.machineId) continue;
        taken.add(child);
        open.push(child);
      }
      const active = typeof group.selected === 'string' ? this.storedKey(group.selected) : '';
      if (open.length)
        this.threads.set(top, { open, selected: open.includes(active) ? active : null });
    }
  };

  /** A direct request for a chat selects it, even when its top-level tab is already in front. */
  openTab = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    const parent = this.coordinatorOf(key);
    const top = parent ?? key;
    const group = this.threads.get(top);
    if (group) this.selectThread(top, group.open, parent ? key : null);
    else this.layout.open({ id: key });
  };

  /** Opening a thread from a deep link may already have made it a top-level tab. */
  openThread = (child: ChatRef, coordinatorId: string): void => {
    const key = chatKey(child);
    const top = chatKey({ machineId: child.machineId, sessionId: coordinatorId });
    if (!coordinatorId || top === key || this.coordinatorOf(top) || this.threads.has(key)) return;
    const previous = this.coordinatorOf(key);
    if (previous) return this.openTab(key);
    this.selectThread(top, [...this.childrenOf(top), key], key);
  };

  private selectThread = (top: string, open: string[], selected: string | null): void => {
    // Publish one change, so the chat never drops out of the open set during a move.
    this.quiet = true;
    try {
      this.threads.set(top, { open, selected });
      this.layout.open({ id: top });
      if (selected && this.layout.has(selected)) this.layout.close([selected]);
    } finally {
      this.quiet = false;
    }
    this.changed();
  };

  /** Shows an open chat (or the Analytics tab) in its group, which takes the focus. */
  activate = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (this.coordinatorOf(key)) return this.openTab(key);
    if (key === ANALYTICS_TAB) {
      // The chat it now covers is the one to come back when it closes.
      const g = this.layout.groupOf(ANALYTICS_TAB);
      const front = g === null ? '' : this.layout.group(g)!.active;
      if (front !== '' && isChat(front)) this.behindAnalytics = front;
    }
    this.layout.activate(key);
  };

  /** Closes a chat tab (after asking, when its files have unsaved edits). */
  close = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (key === ANALYTICS_TAB) return this.closeAnalytics();
    const top = this.coordinatorOf(key);
    if (top)
      return this.guarded([key], () => {
        const group = this.threads.get(top);
        if (!group || !group.open.includes(key)) return;
        const open = group.open.filter((k) => k !== key);
        if (!open.length) this.threads.delete(top);
        else
          this.threads.set(top, { open, selected: group.selected === key ? null : group.selected });
        this.changed();
      });
    if (!this.layout.has(key)) return;
    this.guarded(isChat(key) ? [key] : [], () => this.closeTabs([key]));
  };

  /** "Close others" (a tab's menu): the other tabs of its group go, the Analytics tab too. */
  closeOthers = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    const g = this.groupTabs(key);
    if (!g) return;
    this.closeIn(
      g.tabs.filter((id) => id !== key),
      () => this.layout.activate(key),
    );
  };

  /** "Close to the right": the tabs after it in its group go. */
  closeToRight = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    const g = this.groupTabs(key);
    if (!g) return;
    const after = g.tabs.slice(g.tabs.indexOf(key) + 1);
    const activeGoes = after.includes(g.active);
    this.closeIn(after, () => {
      if (activeGoes) this.layout.activate(key);
    });
  };

  /** "Close all" (a tab's menu): every tab of its group goes (the group with them). */
  closeAll = (chat: ChatRef | string): void => {
    const g = this.groupTabs(this.keyOf(chat));
    if (g) this.closeIn(g.tabs, () => {});
  };

  /** Closes the tabs of every machine not in `machineIds` (they were removed meanwhile). */
  keepMachines = (machineIds: ReadonlySet<string>): void => {
    this.layout.close(
      this.open.filter((k) => {
        const id = parseChatKey(k)?.machineId;
        return id !== undefined && !machineIds.has(id);
      }),
    );
  };

  /** Closes every tab of a machine (it was removed). */
  closeMachine = (machineId: string): void => {
    this.layout.close(this.open.filter((k) => parseChatKey(k)?.machineId === machineId));
  };

  /** Opens (or shows) the Analytics tab, first in the focused group; the chat it covers comes back after. */
  showAnalytics = (): void => {
    if (this.analyticsOpen) return this.activate(ANALYTICS_TAB);
    this.behindAnalytics = this.active ? this.layout.active : null;
    this.layout.open({ id: ANALYTICS_TAB }, { index: 0 });
  };

  /** Closes the Analytics tab; if its group showed it, the chat it covered comes back there. */
  closeAnalytics = (): void => {
    const g = this.layout.groupOf(ANALYTICS_TAB);
    if (g === null) return;
    const shown = this.layout.group(g)!.active === ANALYTICS_TAB;
    const behind = this.behindAnalytics;
    this.behindAnalytics = null;
    this.layout.close([ANALYTICS_TAB]);
    if (shown && behind !== null && this.layout.groupOf(behind) === g && this.layout.focused === g)
      this.layout.activate(behind);
  };

  // ── groups ──────────────────────────────────────────────────────────────

  /** Whether a tab can go into a new group on `edge` of `group` (see `LayoutState.canSplit`). */
  canSplit = (id: string, group: string, edge: Edge): boolean =>
    this.layout.canSplit(this.keyOf(id), group, edge);

  /** "Split right / down" (a tab's menu): the tab into a new group beside its own. */
  splitTab = (chat: ChatRef | string, edge: Edge): void => {
    const key = this.keyOf(chat);
    const g = this.layout.groupOf(key);
    if (g !== null) this.layout.split(key, g, edge);
  };

  /** "Move to group" (a tab's menu): into another group, at its end. */
  moveToGroup = (chat: ChatRef | string, group: string): void =>
    this.layout.move(this.keyOf(chat), { group });

  /** A dragged tab dropped (see `TabDrag`). */
  drop = (id: string, target: DropTarget): void => this.layout.drop(id, target);

  /** Whether one more group can be made (a tab's menu greys out Split otherwise). */
  get canAddGroup(): boolean {
    return this.layout.groups.length < GROUPS_MAX;
  }

  /** Moves a tab to `toIndex` in its group (Ctrl+Shift+Left/Right) and saves the order. */
  move = (chat: ChatRef | string, toIndex: number): void => {
    const key = this.keyOf(chat);
    const g = this.layout.groupOf(key);
    if (g === null) return;
    const group = this.layout.group(g)!;
    const at = Math.max(0, Math.min(toIndex, group.tabs.length - 1));
    if (group.tabs[at]?.id === key) return;
    this.layout.move(key, { group: g, index: at });
  };

  /**
   * The chat `from` is now `to` (it moved to another machine): its tab keeps
   * its place and, if it was in front, stays there. A tab already open on
   * `to` (e.g. an old copy's) gives way to it.
   */
  retarget = (from: ChatRef, to: ChatRef): void => {
    const a = chatKey(from);
    const b = chatKey(to);
    if (a === b) return;
    // A closed tab's too: the colour is the chat's.
    this.colors.move(a, b);
    if (!this.layout.has(a)) return;
    if (this.behindAnalytics === a) this.behindAnalytics = b;
    // Its file tabs first: the tab's change tells subscribers at once, and the
    // workspaces then keep only the chats open (`b`, no longer `a`).
    this.retargeted?.(a, b);
    this.layout.replace(a, { id: b });
  };

  /** The tab ids of `id`'s group and its active one; undefined when it isn't open. */
  private groupTabs = (id: string): { tabs: string[]; active: string } | undefined => {
    const g = this.layout.groupOf(id);
    const group: Group<TopTab> | undefined = g === null ? undefined : this.layout.group(g);
    return group && { tabs: group.tabs.map((t) => t.id), active: group.active };
  };

  /** Closes `ids` (asking first for chats with unsaved files), then runs `after`. */
  private closeIn = (ids: string[], after: () => void): void => {
    if (ids.length === 0) return;
    const chats = ids.filter(isChat);
    this.guarded(chats, () => {
      this.closeTabs(ids);
      after();
    });
  };

  /**
   * Closes tabs. The chat behind the Analytics tab, closed, gives way to the
   * tab that takes its place in its group (it comes back instead).
   */
  private closeTabs = (ids: readonly string[]): void => {
    const gone = new Set(ids);
    if (gone.has(ANALYTICS_TAB)) this.behindAnalytics = null;
    const behind = this.behindAnalytics;
    if (behind !== null && gone.has(behind)) {
      const g = this.groupTabs(behind)?.tabs ?? [];
      const at = g.indexOf(behind);
      const right = g.slice(at + 1).find((id) => !gone.has(id) && isChat(id));
      const left = g
        .slice(0, at)
        .reverse()
        .find((id) => !gone.has(id) && isChat(id));
      this.behindAnalytics = right ?? left ?? null;
    }
    this.layout.close(ids);
  };

  /** Runs `close` now, or once the user agreed to lose unsaved file edits in `keys`' chats. */
  private guarded = (keys: string[], close: () => void): void => {
    const ok =
      keys.length === 0 || !this.guard
        ? true
        : this.guard(keys.flatMap((key) => [key, ...this.childrenOf(key)]));
    if (ok === true) return close();
    if (ok === false) return;
    void ok.then((yes) => {
      if (yes) close();
    });
  };

  /** A stored entry's key now: the `local` fallback becomes This PC's real id. */
  private storedKey = (stored: string): string => {
    const ref = parseChatKey(stored);
    return ref?.machineId === LOCAL_FALLBACK_ID
      ? chatKey({ machineId: this.localId(), sessionId: ref.sessionId })
      : this.keyOf(stored);
  };

  private changed = (persist = true): void => {
    if (this.quiet) return;
    for (const top of this.threads.keys()) if (!this.layout.has(top)) this.threads.delete(top);
    if (persist && this.api) {
      const value: Persisted = {
        open: this.topKeys,
        active: this.active
          ? this.layout.active
          : this.analyticsShown
            ? this.behindAnalytics
            : null,
        ...(this.threads.size && { threads: Object.fromEntries(this.threads) }),
        layout: storedLayout(
          this.layout.root,
          (t) => isChat(t.id),
          // Behind the Analytics tab, the chat it covers is the one to come back.
          (g) =>
            this.behindAnalytics && g.tabs.some((t) => t.id === this.behindAnalytics)
              ? this.behindAnalytics
              : '',
        ),
        focused: this.layout.focused,
      };
      quietly(this.api.request('uiState.set', { key: TABS_KEY, value }));
    }
    for (const cb of this.subscribers) cb();
  };
}

/**
 * A layout stored before editor groups (#116): the chats side by side become
 * a row of groups, one chat each; the focused one's group also takes every
 * other open tab (in tab order). Without a split, one group of every tab.
 */
const migrateSplit = (
  open: string[],
  active: string | null,
  split: unknown,
  keyOf: (stored: string) => string,
): { layout: StoredLayout; focused?: string } => {
  const one = (): { layout: StoredLayout } => ({
    layout: { kind: 'group', id: 'g1', tabs: open, active: active ?? open[0] ?? '' },
  });
  if (!split || typeof split !== 'object') return one();
  const s = split as { keys?: unknown; sizes?: unknown; focused?: unknown };
  if (!Array.isArray(s.keys)) return one();
  const listed: unknown[] = s.keys;
  const given = Array.isArray(s.sizes) ? fractions(s.sizes, listed.length) : null;
  const panes: { key: string; size: number }[] = [];
  listed.forEach((k, i) => {
    if (typeof k !== 'string') return;
    const key = keyOf(k);
    if (!open.includes(key) || panes.some((p) => p.key === key)) return;
    panes.push({ key, size: given?.[i] ?? 1 });
  });
  const kept = panes.slice(0, GROUPS_MAX);
  if (kept.length < 2) return one();
  const keys = kept.map((p) => p.key);
  const stored = typeof s.focused === 'string' ? keyOf(s.focused) : null;
  const focused =
    stored !== null && keys.includes(stored)
      ? stored
      : active !== null && keys.includes(active)
        ? active
        : keys[0]!;
  const rest = open.filter((k) => !keys.includes(k) || k === focused);
  return {
    layout: {
      kind: 'split',
      id: 's1',
      dir: 'row',
      sizes: kept.map((p) => p.size),
      children: keys.map((key, i) => ({
        kind: 'group',
        id: `g${i + 1}`,
        tabs: key === focused ? rest : [key],
        active: key,
      })),
    },
    focused: `g${keys.indexOf(focused) + 1}`,
  };
};

export const tabs = new TabsState();
