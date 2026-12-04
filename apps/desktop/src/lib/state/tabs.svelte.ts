import { quietly, type Api } from './api';
import { chatKey, LOCAL_FALLBACK_ID, parseChatKey, type ChatRef } from './refs';
import { moveBefore } from './strip-order';

export const TABS_KEY = 'tabs';

/** Up to three chats side by side. */
export const SPLIT_MAX = 3;

/**
 * Whole chats side by side in the main pane: their keys left to right, each
 * pane's share of the width (fractions summing to 1), and the focused pane's
 * key (the active chat while the split is on screen).
 */
export type Split = { keys: string[]; sizes: number[]; focused: string };

/**
 * Stored on the local service (the layout belongs to this desktop): chat keys
 * since remote machines; `split` only while chats are side by side.
 */
type Persisted = { open: string[]; active: string | null; split?: Split };

/** `sizes` as fractions summing to 1, or null unless they are `count` positive numbers. */
const fractions = (sizes: readonly unknown[], count: number): number[] | null => {
  if (sizes.length !== count) return null;
  const nums = sizes.filter((x): x is number => typeof x === 'number');
  if (nums.length !== count || !nums.every((x) => Number.isFinite(x) && x > 0)) return null;
  const sum = nums.reduce((s, x) => s + x, 0);
  return nums.map((x) => x / sum);
};

const equal = (count: number): number[] => Array.from({ length: count }, () => 1 / count);

/**
 * One machine's view of the tabs: the session ids of its open tabs, and of the
 * active tab when that one is on this machine. What a scope's stores need.
 */
export type MachineTabs = {
  readonly open: string[];
  readonly active: string | null;
  /** The session ids of its chats on screen: the active one, or those side by side. */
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

export class TabsState {
  /** Chat keys (`machineId/sessionId`, see `refs.ts`) in tab order. */
  open = $state<string[]>([]);
  /**
   * The chat key on screen; null when none is (no tabs, or the Analytics view
   * is shown). Side by side, the focused pane's chat: "the chat" for shortcuts.
   */
  active = $state<string | null>(null);
  restored = $state(false);
  /**
   * v1.3 analytics: the Analytics view has a tab of its own in the tab bar
   * (not a chat, so not in `open` and not remembered across restarts), and
   * `analyticsShown` while it fills the main pane instead of a chat.
   */
  analyticsOpen = $state(false);
  analyticsShown = $state(false);
  /** The chat that was active when the Analytics view was shown: it comes back after. */
  private behindAnalytics: string | null = null;
  /**
   * Chats side by side (2–3), or null. Remembered with the tabs; the
   * Analytics view covers it while shown. Never on the phone.
   */
  split = $state.raw<Split | null>(null);
  /**
   * The split's row is wide enough for every pane (the main pane says, see
   * `SplitPanes`); when not, only the focused chat is on screen.
   */
  splitFits = $state(true);
  /** Chat tabs picked with Ctrl/Cmd+click, in the order picked (not remembered). */
  selection = $state.raw<string[]>([]);

  /** The order changed by a drag and is not saved yet. */
  private unsaved = false;

  private api: Api | null = null;
  private localId: () => string = () => LOCAL_FALLBACK_ID;
  private readonly subscribers = new Set<() => void>();
  private guard: CloseGuard | null = null;
  private retargeted: ((from: string, to: string) => void) | null = null;

  init = (api: Api, opts: TabsOptions = {}): void => {
    this.api = api;
    if (opts.localMachineId) this.localId = opts.localMachineId;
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

  /** Called after the set of open tabs or the active tab changed. */
  subscribe = (cb: () => void): (() => void) => {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  };

  /**
   * The key of a chat. A string is taken as a chat key when it is one, else
   * (until every caller passes a `ChatRef`) as a session id on This PC.
   */
  keyOf = (chat: ChatRef | string): string =>
    typeof chat !== 'string'
      ? chatKey(chat)
      : parseChatKey(chat)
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
   * The chats on screen: those side by side (only the focused one while the
   * row is too narrow for them), else the active one (none behind the Analytics view).
   */
  get shown(): string[] {
    if (this.analyticsShown) return [];
    if (this.split && this.splitFits) return this.split.keys;
    return this.active === null ? [] : [this.active];
  }

  /** Whether a chat is on screen (the active one, or one side by side). */
  isShown = (key: string): boolean => this.shown.includes(key);

  /**
   * A chat side by side in a pane that is not the focused one: shortcuts that
   * act on "the chat" leave it to the focused pane.
   */
  inUnfocusedPane = (chat: ChatRef | string): boolean => {
    const key = this.keyOf(chat);
    return this.split !== null && this.split.keys.includes(key) && this.active !== key;
  };

  /**
   * Loads the persisted layout from the service (`uiState`). Entries stored
   * before remote machines (bare session ids), and keys made while This PC's id
   * was not known (`local/…`), are This PC's.
   */
  restore = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const { value } = await this.api.request('uiState.get', { key: TABS_KEY });
      const v = value as Partial<Persisted> | null;
      if (v && Array.isArray(v.open)) {
        const keys = v.open.filter((x): x is string => typeof x === 'string').map(this.storedKey);
        this.open = [...new Set(keys)];
        const active = typeof v.active === 'string' ? this.storedKey(v.active) : null;
        this.active =
          active !== null && this.open.includes(active) ? active : (this.open[0] ?? null);
        this.split = this.restoredSplit(v.split);
        if (this.split) this.active = this.split.focused;
      }
    } catch {
      // Start with no tabs; the layout is a convenience.
    }
    this.restored = true;
    this.changed(false);
  };

  /** Opens a chat's tab and shows it (side by side: in the focused pane). */
  openTab = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (!this.open.includes(key)) this.open = [...this.open, key];
    this.show(key);
    this.changed();
  };

  /**
   * Shows an open chat. Side by side, a chat in the split takes the focus and
   * one outside it replaces the focused pane's chat. Clears the selection.
   */
  activate = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (!this.open.includes(key)) return;
    if (this.selection.length > 0) this.selection = [];
    else if (this.active === key) return;
    this.show(key);
    this.changed();
  };

  /** Closes a chat tab (after asking, when its files have unsaved edits). */
  close = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    this.guarded([key], () => {
      if (this.remove(key)) this.changed();
    });
  };

  /** "Close others" (the tab menu): every tab but `chat`'s goes, the Analytics tab too, and `chat` is shown. */
  closeOthers = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (!this.open.includes(key)) return;
    this.guarded(
      this.open.filter((k) => k !== key),
      () => {
        if (!this.open.includes(key)) return;
        this.open = [key];
        this.split = null;
        this.selection = [];
        this.dropAnalytics();
        this.active = key;
        this.changed();
      },
    );
  };

  /** "Close to the right": the tabs after `chat`'s go; if the active one went, `chat` is shown instead. */
  closeToRight = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    const i = this.open.indexOf(key);
    if (i < 0 || i === this.open.length - 1) return;
    this.guarded(this.open.slice(i + 1), () => {
      const at = this.open.indexOf(key);
      if (at < 0) return;
      const kept = this.open.slice(0, at + 1);
      // Their panes go one by one, as when each tab closes.
      for (const gone of this.open.slice(at + 1)) this.leaveSplit(gone);
      this.open = kept;
      this.selection = this.selection.filter((k) => kept.includes(k));
      if (this.active !== null && !kept.includes(this.active)) this.active = key;
      if (this.behindAnalytics !== null && !kept.includes(this.behindAnalytics)) {
        this.behindAnalytics = key;
      }
      this.changed();
    });
  };

  /** Every chat tab goes; the Analytics tab, if open, stays and is shown ("Close others" on it). */
  closeChats = (): void => {
    if (this.open.length === 0) return;
    this.guarded([...this.open], () => {
      this.open = [];
      this.split = null;
      this.selection = [];
      this.active = null;
      this.behindAnalytics = null;
      this.analyticsShown = this.analyticsOpen;
      this.changed();
    });
  };

  /** "Close all": every tab goes, the Analytics tab too. */
  closeAll = (): void => {
    if (this.open.length === 0 && !this.analyticsOpen) return;
    this.guarded([...this.open], () => {
      this.open = [];
      this.split = null;
      this.selection = [];
      this.active = null;
      this.dropAnalytics();
      this.changed();
    });
  };

  /** Closes the tabs of every machine not in `machineIds` (they were removed meanwhile). */
  keepMachines = (machineIds: ReadonlySet<string>): void => {
    const keys = this.open.filter((k) => {
      const id = parseChatKey(k)?.machineId;
      return id !== undefined && !machineIds.has(id);
    });
    for (const key of keys) this.remove(key);
    if (keys.length > 0) this.changed();
  };

  /** Closes every tab of a machine (it was removed). */
  closeMachine = (machineId: string): void => {
    const keys = this.open.filter((k) => parseChatKey(k)?.machineId === machineId);
    for (const key of keys) this.remove(key);
    if (keys.length > 0) this.changed();
  };

  /** Opens (or switches to) the Analytics view; the active chat steps aside until it closes. */
  showAnalytics = (): void => {
    if (this.analyticsShown) return;
    this.selection = [];
    this.behindAnalytics = this.active;
    this.analyticsOpen = true;
    this.analyticsShown = true;
    this.active = null;
    this.changed();
  };

  /** Closes the Analytics tab; if it was on screen, the chat behind it comes back. */
  closeAnalytics = (): void => {
    if (!this.analyticsOpen) return;
    this.analyticsOpen = false;
    if (this.analyticsShown) {
      this.analyticsShown = false;
      this.active = this.behindAnalytics ?? this.open.at(-1) ?? null;
    }
    this.behindAnalytics = null;
    this.changed();
  };

  // ── side by side ────────────────────────────────────────────────────────

  /**
   * Ctrl/Cmd+click on a chat tab: adds it to the selection or takes it out.
   * A selection starts from what is on screen (the active chat, or the chats
   * side by side), so one Ctrl+click on another tab picks two chats.
   */
  toggleSelect = (chat: ChatRef | string): void => {
    const key = this.keyOf(chat);
    if (!this.open.includes(key)) return;
    const start = this.selection.length === 0;
    const base = start ? this.shown : this.selection;
    if (start && base.length === 1 && base[0] === key) this.selection = [key];
    else if (base.includes(key)) this.selection = base.filter((k) => k !== key);
    else this.selection = [...base, key];
  };

  clearSelection = (): void => {
    if (this.selection.length > 0) this.selection = [];
  };

  /** Two or three chats are selected: "Side by side" can show them. */
  get canSideBySide(): boolean {
    return this.selection.length >= 2 && this.selection.length <= SPLIT_MAX;
  }

  /**
   * The chats a tab's "Side by side" (its right-click menu) would show: the
   * selection when the tab is in it, else the chats on screen (behind the
   * Analytics view too) and this one.
   */
  sideBySideWith = (key: string): string[] => {
    if (this.selection.length >= 2 && this.selection.includes(key)) return this.selection;
    const current = this.analyticsShown ? this.behindAnalytics : this.active;
    const base = this.split ? this.split.keys : current !== null ? [current] : [];
    return base.includes(key) ? base : [...base, key];
  };

  /**
   * Shows 2–3 open chats (the selection by default) side by side, in tab
   * order, equally wide. The active chat keeps the focus when it is among them.
   */
  sideBySide = (keys: readonly string[] = this.selection): void => {
    const wanted = new Set(keys.map(this.keyOf));
    const picked = this.open.filter((k) => wanted.has(k));
    if (picked.length !== wanted.size || picked.length < 2 || picked.length > SPLIT_MAX) return;
    const focused = this.active !== null && picked.includes(this.active) ? this.active : picked[0]!;
    this.split = { keys: picked, sizes: equal(picked.length), focused };
    this.selection = [];
    this.analyticsShown = false;
    this.active = focused;
    this.changed();
  };

  /** Back to one chat: the focused one. */
  unsplit = (): void => {
    const s = this.split;
    if (!s) return;
    this.split = null;
    if (!this.analyticsShown) this.active = s.focused;
    this.changed();
  };

  /** Whether the split's row holds every pane (not remembered: it depends on the window). */
  setSplitFits = (fits: boolean): void => {
    if (this.splitFits === fits) return;
    this.splitFits = fits;
    this.changed(false);
  };

  /** The panes' new widths (made fractions; ignored unless one positive number per pane). */
  setSplitSizes = (sizes: readonly number[]): void => {
    const s = this.split;
    const next = s ? fractions(sizes, s.keys.length) : null;
    if (!s || !next || next.every((x, i) => x === s.sizes[i])) return;
    this.split = { ...s, sizes: next };
    this.changed();
  };

  /** Moves a tab to `toIndex` among the open tabs (Ctrl+Shift+Left/Right) and saves the order. */
  move = (chat: ChatRef | string, toIndex: number): void => {
    const key = this.keyOf(chat);
    if (!this.open.includes(key)) return;
    const rest = this.open.filter((x) => x !== key);
    const at = Math.max(0, Math.min(toIndex, rest.length));
    this.moveBefore(key, rest[at] ?? null);
    this.saveOrder();
  };

  /**
   * Moves a tab to just before the tab `before` (null: to the end), as a drag
   * goes on. Not saved until `saveOrder` (the drop): a drag passes many places.
   */
  moveBefore = (chat: ChatRef | string, before: string | null): void => {
    const next = moveBefore(this.open, this.keyOf(chat), before);
    if (next === this.open) return;
    this.open = next;
    if (this.split) this.split = this.inTabOrder(this.split);
    this.unsaved = true;
    this.changed(false);
  };

  /** Saves the tabs' order after `moveBefore` (nothing when nothing moved). */
  saveOrder = (): void => {
    if (!this.unsaved) return;
    this.unsaved = false;
    this.changed();
  };

  /**
   * The chat `from` is now `to` (it moved to another machine): its tab keeps
   * its place and, if it was the active one, stays active; so does its pane
   * side by side. A tab already open on `to` (e.g. an old copy's) gives way to it.
   */
  retarget = (from: ChatRef, to: ChatRef): void => {
    const a = chatKey(from);
    const b = chatKey(to);
    if (a === b || !this.open.includes(a)) return;
    const swap = (key: string): string => (key === a ? b : key);
    if (this.open.includes(b)) this.leaveSplit(b);
    this.open = this.open.filter((k) => k !== b).map(swap);
    this.active = this.active === null ? null : swap(this.active);
    this.behindAnalytics = this.behindAnalytics === null ? null : swap(this.behindAnalytics);
    const s = this.split;
    if (s) this.split = { ...s, keys: s.keys.map(swap), focused: swap(s.focused) };
    this.selection = this.selection.filter((k) => k !== b).map(swap);
    this.retargeted?.(a, b);
    this.changed();
  };

  /** Runs `close` now, or once the user agreed to lose unsaved file edits in `keys`' chats. */
  private guarded = (keys: string[], close: () => void): void => {
    const ok = keys.length === 0 || !this.guard ? true : this.guard(keys);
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

  /** The stored split, kept to the chats still open (null when fewer than two are). */
  private restoredSplit = (stored: unknown): Split | null => {
    if (typeof stored !== 'object' || stored === null) return null;
    const v = stored as { keys?: unknown; sizes?: unknown; focused?: unknown };
    if (!Array.isArray(v.keys)) return null;
    const listed: unknown[] = v.keys;
    const sizes = Array.isArray(v.sizes) ? fractions(v.sizes, listed.length) : null;
    const panes: { key: string; size: number }[] = [];
    listed.forEach((k, i) => {
      if (typeof k !== 'string') return;
      const key = this.storedKey(k);
      if (!this.open.includes(key) || panes.some((p) => p.key === key)) return;
      // Without usable sizes every pane gets the same.
      panes.push({ key, size: sizes?.[i] ?? 1 });
    });
    // In tab order, as the panes always are.
    const kept = panes
      .slice(0, SPLIT_MAX)
      .sort((a, b) => this.open.indexOf(a.key) - this.open.indexOf(b.key));
    if (kept.length < 2) return null;
    const keys = kept.map((p) => p.key);
    const focused = typeof v.focused === 'string' ? this.storedKey(v.focused) : null;
    return {
      keys,
      sizes: fractions(
        kept.map((p) => p.size),
        kept.length,
      )!,
      focused:
        focused !== null && keys.includes(focused)
          ? focused
          : this.active !== null && keys.includes(this.active)
            ? this.active
            : keys[0]!,
    };
  };

  /**
   * Shows `key`: side by side, as the focused pane when it is in the split,
   * else in the focused pane's place.
   */
  private show = (key: string): void => {
    this.analyticsShown = false;
    const s = this.split;
    if (s) {
      const keys = s.keys.includes(key) ? s.keys : s.keys.map((k) => (k === s.focused ? key : k));
      this.split = this.inTabOrder({ ...s, keys, focused: key });
    }
    this.active = key;
  };

  /** `s` with its panes in the order of their tabs, each keeping its width. */
  private inTabOrder = (s: Split): Split => {
    const at = (k: string): number => this.open.indexOf(k);
    const order = s.keys.map((_, i) => i).sort((a, b) => at(s.keys[a]!) - at(s.keys[b]!));
    if (order.every((x, i) => x === i)) return s;
    return { ...s, keys: order.map((i) => s.keys[i]!), sizes: order.map((i) => s.sizes[i]!) };
  };

  /** Closes the Analytics tab without bringing back the chat behind it (the caller sets `active`). */
  private dropAnalytics = (): void => {
    this.analyticsOpen = false;
    this.analyticsShown = false;
    this.behindAnalytics = null;
  };

  /** Drops the tab of `key` (without notifying); false when it was not open. */
  private remove = (key: string): boolean => {
    const i = this.open.indexOf(key);
    if (i < 0) return false;
    this.open = this.open.filter((x) => x !== key);
    this.selection = this.selection.filter((x) => x !== key);
    // Side by side, the neighbouring pane comes forward; else the neighbouring tab.
    if (this.leaveSplit(key) !== null) return true;
    const neighbour = this.open[Math.min(i, this.open.length - 1)] ?? null;
    if (this.active === key) this.active = neighbour;
    if (this.behindAnalytics === key) this.behindAnalytics = neighbour;
    return true;
  };

  /**
   * Takes `key`'s pane out of the split (without notifying): its width goes to
   * the pane on its left (the first pane's to the right one), which also takes
   * the focus if `key` had it. One pane left is no split. Returns that
   * neighbour, or null when `key` had no pane.
   */
  private leaveSplit = (key: string): string | null => {
    const s = this.split;
    const at = s ? s.keys.indexOf(key) : -1;
    if (!s || at < 0) return null;
    const to = at > 0 ? at - 1 : 1;
    const neighbour = s.keys[to]!;
    const keys = s.keys.filter((_, i) => i !== at);
    const sizes = s.sizes
      .map((x, i) => (i === to ? x + s.sizes[at]! : x))
      .filter((_, i) => i !== at);
    this.split =
      keys.length < 2 ? null : { keys, sizes, focused: s.focused === key ? neighbour : s.focused };
    if (this.active === key) this.active = neighbour;
    if (this.behindAnalytics === key) this.behindAnalytics = neighbour;
    return neighbour;
  };

  private changed = (persist = true): void => {
    if (persist) this.unsaved = false;
    if (persist && this.api) {
      // Behind the Analytics view, the chat it covers is still the one to restore.
      const active = this.analyticsShown ? this.behindAnalytics : this.active;
      const value: Persisted = { open: [...this.open], active };
      if (this.split) value.split = { ...this.split, keys: [...this.split.keys] };
      quietly(this.api.request('uiState.set', { key: TABS_KEY, value }));
    }
    for (const cb of this.subscribers) cb();
  };
}

export const tabs = new TabsState();
