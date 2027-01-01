/**
 * Getting the user's attention (spec §6.2): an OS notification when a chat
 * starts needing the user, or finishes a turn ("Your turn", v1.1 §3), and they
 * are not looking at it; the tray badge with the number of chats waiting (the
 * service counts unread chats in it); and the window's focus reported to the
 * service (`ui.visibility`, which paces external-session polling).
 *
 * v1.3 B: "Scheduled message sent to ‹title›" when a scheduled send goes out
 * (the notifications setting; saying so when it went out late).
 *
 * v1.2 §3: "‹title› is back from hold" when a hold runs out (`chatBackFromHold`,
 * same setting and focus rule as Needs you). Holds that end together (a bulk
 * hold) are one notification, "‹title› and N more are back from hold". The
 * service announces a hold only to connected windows, so on every connect the
 * chats back from hold that were never announced are, the same way. Each is
 * announced once, also across restarts: the announced ids are kept in
 * `uiState`, and an id is forgotten only once its chat is idle and no longer
 * back from hold (seen, or moved), so its next hold is announced again.
 *
 * Marking a finished chat seen is `YourTurnState`'s job.
 *
 * The notification plugin cannot report clicks (ruling R26), and the window
 * gaining focus is not taken for one: coming back to Threadgarden changes
 * neither the selected place nor the open tab.
 *
 * Remote machines: every machine's scope gets a watcher of its own (started
 * when the machine appears, stopped when it goes), so every machine's chats
 * notify; a notification is known by its chat key (`machineId/sessionId`), and
 * with more than one machine one from another machine names it first
 * ("Ubuntu PC · tg-cli · needs permission"). The window's focus and the tray
 * badge are watched once: the badge shows This PC's Needs you count, which
 * already adds up every machine's.
 *
 * The phone (`isPhone`) does none of this: its core alerts, also while the
 * screens are closed, and has no tray. It never reports `ui.visibility`, which
 * would change the machine's pace for its other clients, and never stores the
 * announced holds on a machine. The core is only told which chat is in front
 * of the owner (`setActiveChat`), so it doesn't alert for that one.
 */
import { messagePreview, type ChatStatus, type ChatSummary } from '@threadgarden/protocol';
import { baseName } from './components/layout/chat-info';
import {
  isPhone,
  notify as nativeNotify,
  setActiveChat as nativeSetActiveChat,
  setTrayNeedsYou as nativeSetTray,
} from './native';
import { quietly } from './state/api';
import { machineLabel, machineNameOf, type MachinesState } from './state/machines.svelte';
import type { PowerState } from './state/power.svelte';
import { phoneNav, type PhoneNavState } from './state/phone-nav.svelte';
import type { PlacesState } from './state/places.svelte';
import { chatKey, parseChatKey } from './state/refs';
import type { MachineScope, Scopes } from './state/scope';
import type { SettingsState } from './state/settings.svelte';
import type { TabsState } from './state/tabs.svelte';

/** `uiState` key: the chats whose return from hold was announced (v1.2 §3). */
export const HOLDS_ANNOUNCED_KEY = 'holds.announced';
/** Chats under Needs you read on connect to find unannounced returns from hold. */
const BACK_FROM_HOLD_LIMIT = 200;
/** Holds ending within this long of each other are announced together. */
export const BACK_FROM_HOLD_BATCH_MS = 500;
/** "Back from hold" reads false while a chat is in use (B1); such a chat is not forgotten. */
const IN_USE: ReadonlySet<ChatStatus> = new Set(['needsYou', 'working']);

export type AttentionDeps = {
  /** Every machine's stores: one watcher per scope, for as long as the scope is there. */
  scopes: Pick<Scopes, 'observe' | 'all' | 'local'>;
  /** Names the machine of a notification from another machine. */
  machines: Pick<MachinesState, 'get' | 'several'>;
  settings: Pick<SettingsState, 'value'>;
  /** Power control: a machine whose idle shutdown is paused by unpushed work notifies once (Task 15). */
  power?: Pick<PowerState, 'onBlocked' | 'watchBlocked' | 'needsYouCount'>;
  /** The tabs (chat keys): the chats shown are in front of the user (the phone follows the active one). */
  tabs: Pick<TabsState, 'active' | 'shown'> & Partial<Pick<TabsState, 'subscribe'>>;
  /** This PC's places: the tray count (Needs you summed across machines). */
  places: Pick<PlacesState, 'subscribeCounts'>;
  notify?: typeof nativeNotify;
  setTrayNeedsYou?: typeof nativeSetTray;
  /** The phone's: tells the core the chat in front of the owner. */
  setActiveChat?: typeof nativeSetActiveChat;
  /** A phone tab can stay active while its owner is on the lists. */
  nav?: Pick<PhoneNavState, 'level' | 'subscribe'>;
  win?: Window;
  /** How long live returns from hold are gathered into one notification (tests shorten it). */
  backFromHoldBatchMs?: number;
};

/** Starts watching every machine; returns a function that stops. */
export const startAttention = (deps: AttentionDeps): (() => void) => {
  if (isPhone) return followActiveChat(deps);
  const { scopes, places } = deps;
  const setTray = deps.setTrayNeedsYou ?? nativeSetTray;
  const win = deps.win ?? window;
  const doc = win.document;

  const shared: AttentionShared = {
    focused: doc.visibilityState !== 'hidden' && doc.hasFocus(),
    reporters: new Set(),
  };
  let badge = -1;

  const reportAll = (): void => {
    for (const report of shared.reporters) report();
  };
  const onFocus = (): void => {
    shared.focused = true;
    reportAll();
  };
  const onBlur = (): void => {
    shared.focused = false;
    reportAll();
  };
  const onVisibility = (): void => {
    if (doc.visibilityState === 'hidden') onBlur();
  };

  win.addEventListener('focus', onFocus);
  win.addEventListener('blur', onBlur);
  doc.addEventListener('visibilitychange', onVisibility);

  const offScopes = scopes.observe((scope) => watch(scope, deps, shared));
  // The tray shows the Needs you count: chats waiting plus machines whose shutdown is paused.
  let chatsWaiting = 0;
  const showTray = (): void => {
    const n = deps.power ? deps.power.needsYouCount(chatsWaiting) : chatsWaiting;
    if (n === badge) return;
    badge = n;
    quietly(setTray(badge));
  };
  const offBlocked = deps.power?.watchBlocked(showTray);
  const offTray = places.subscribeCounts((counts) => {
    chatsWaiting = counts.needsYou;
    showTray();
  });

  return () => {
    win.removeEventListener('focus', onFocus);
    win.removeEventListener('blur', onBlur);
    doc.removeEventListener('visibilitychange', onVisibility);
    offScopes();
    offTray();
    offBlocked?.();
  };
};

/**
 * The phone's part: the core is told the active chat while the app is in front,
 * and none while it's in the background, each change once.
 */
const followActiveChat = (deps: AttentionDeps): (() => void) => {
  const tell = deps.setActiveChat ?? nativeSetActiveChat;
  const nav = deps.nav ?? phoneNav;
  const doc = (deps.win ?? window).document;
  let told: string | null | undefined;
  const update = (): void => {
    const key = doc.visibilityState === 'hidden' || nav.level !== 'chat' ? null : deps.tabs.active;
    if (key === told) return;
    told = key;
    const ref = key === null ? null : parseChatKey(key);
    quietly(tell(ref?.machineId ?? null, ref?.sessionId ?? null));
  };
  doc.addEventListener('visibilitychange', update);
  const offTabs = deps.tabs.subscribe?.(update);
  const offNav = nav.subscribe(update);
  update();
  return () => {
    doc.removeEventListener('visibilitychange', update);
    offNav();
    offTabs?.();
  };
};

/** What the watchers of every machine share: the window's focus. */
type AttentionShared = {
  focused: boolean;
  /** Each machine's `ui.visibility` reporter, run when the focus changes. */
  reporters: Set<(force?: boolean) => void>;
};

/** One machine's notifications; returns a function that stops them. */
const watch = (scope: MachineScope, deps: AttentionDeps, shared: AttentionShared): (() => void) => {
  const { api, places } = scope;
  const { settings, tabs, machines } = deps;
  const notify = deps.notify ?? nativeNotify;
  const local = scope === deps.scopes.local();

  let reported: boolean | null = null;
  const report = (force = false): void => {
    if (!force && reported === shared.focused) return;
    if (api.status !== 'open') return; // sent again on the next hello
    reported = shared.focused;
    quietly(api.request('ui.visibility', { visible: shared.focused }));
  };
  shared.reporters.add(report);

  const keyOf = (sessionId: string): string => chatKey({ machineId: scope.machineId, sessionId });
  /** The chat is on screen (the active tab of a group shown) in a focused window: in front of the user. */
  const visible = (sessionId: string): boolean =>
    shared.focused && tabs.shown.includes(keyOf(sessionId));
  /** With more than one machine, another machine's notification names it first. */
  const body = (text: string): string => {
    const m = local || !machines.several ? undefined : machines.get(scope.machineId);
    if (!m) return text;
    return text ? `${machineLabel(m)} · ${text}` : machineLabel(m);
  };
  const say = (title: string, text: string, sessionId: string): void => {
    quietly(notify(messagePreview(title), body(messagePreview(text)), keyOf(sessionId)));
  };

  // ── v1.2 §3: back from hold ──
  type Back = { sessionId: string; title: string; projectName: string };
  const batchMs = deps.backFromHoldBatchMs ?? BACK_FROM_HOLD_BATCH_MS;
  /**
   * The announced ids. Live announcements are added at once (so a connect-time
   * catch-up running meanwhile does not repeat them); the stored ones are
   * merged in on first use.
   */
  const announced = new Set<string>();
  let loaded = false;
  /** Reads and writes of the stored ids run one at a time, in order. */
  let chain: Promise<void> = Promise.resolve();
  const serially = (task: () => Promise<void>): void => {
    chain = chain.then(task).catch(() => {});
  };
  const load = async (): Promise<void> => {
    if (loaded) return;
    const { value } = await api.request('uiState.get', { key: HOLDS_ANNOUNCED_KEY });
    for (const v of Array.isArray(value) ? value : []) {
      if (typeof v === 'string') announced.add(v);
    }
    loaded = true;
  };
  const save = async (): Promise<void> => {
    await api.request('uiState.set', { key: HOLDS_ANNOUNCED_KEY, value: [...announced] });
  };
  const projectName = (s: Pick<ChatSummary, 'projectId' | 'cwd'>): string =>
    places.projects.find((p) => p.projectId === s.projectId)?.displayName ?? baseName(s.cwd);

  /** One notification for chats back from hold (those on screen left out). */
  const post = (chats: readonly Back[], enabled: boolean): void => {
    const shown = chats.filter((c) => !visible(c.sessionId));
    const first = shown[0];
    if (!enabled || !first) return;
    const title =
      shown.length === 1
        ? `${first.title} is back from hold`
        : `${first.title} and ${shown.length - 1} more are back from hold`;
    say(title, shown.length === 1 ? first.projectName : '', first.sessionId);
  };

  /** Live returns gathered for one notification and one save. */
  let pending: Back[] = [];
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  const flushPending = (): void => {
    batchTimer = undefined;
    const batch = pending;
    pending = [];
    post(batch, settings.value.notifications);
    serially(async () => {
      await load();
      await save();
    });
  };

  /** Holds that ran out while no window listened: announced once, like live ones. */
  const catchUp = async (): Promise<void> => {
    const [, needsYou, current] = await Promise.all([
      load(),
      api.request('sessions.list', { place: { kind: 'needsYou' }, limit: BACK_FROM_HOLD_LIMIT }),
      // Settings (This PC's) may not be loaded yet on the first connect.
      deps.scopes
        .local()
        .api.request('settings.get', {})
        .catch(() => settings.value),
    ]);
    // Ids missing from the list are kept: the chat may be busy, or beyond the list's end.
    const fresh = needsYou.items.filter(
      (s) => s.backFromHold === true && !announced.has(s.sessionId),
    );
    if (fresh.length === 0) return;
    for (const s of fresh) announced.add(s.sessionId);
    await save();
    post(
      fresh.map((s) => ({ sessionId: s.sessionId, title: s.title, projectName: projectName(s) })),
      current.notifications,
    );
  };

  /**
   * Announced chats that changed: forget the idle ones no longer back from
   * hold, and any put on hold again (busy or not), so that hold's end is
   * announced too.
   */
  const prune = async (sessionIds: string[]): Promise<void> => {
    await load();
    const ids = sessionIds.filter((id) => announced.has(id));
    if (ids.length === 0) return;
    const { items } = await api.request('sessions.summaries', { sessionIds: ids });
    const byId = new Map(items.map((s) => [s.sessionId, s]));
    const gone = ids.filter((id) => {
      const s = byId.get(id);
      return !s || s.bucket === 'onHold' || (!s.backFromHold && !IN_USE.has(s.status));
    });
    if (gone.length === 0) return;
    for (const id of gone) announced.delete(id);
    await save();
  };

  const offs = [
    // Unpushed work paused this machine's idle shutdown (once per transition into blocked).
    ...(deps.power
      ? [
          deps.power.onBlocked((id) => {
            if (id !== scope.machineId || !settings.value.notifications) return;
            const name = machineNameOf(machines, id);
            quietly(notify(`Unpushed work on ${name} — shutdown is paused`, '', id));
          }),
        ]
      : []),
    api.onOpen(() => report(true)),
    api.onOpen(() => serially(catchUp)),
    api.on('chatBackFromHold', (e) => {
      announced.add(e.sessionId);
      pending.push(e);
      batchTimer ??= setTimeout(flushPending, batchMs);
    }),
    api.on('sessions.changed', (e) => {
      if (e.sessionIds.some((id) => announced.has(id))) serially(() => prune(e.sessionIds));
    }),
    api.on('needsYou', (e) => {
      if (!settings.value.notifications) return;
      // Already in front of the user: the chat is the active tab of a focused window.
      if (visible(e.sessionId)) return;
      say(e.title, `${e.projectName} · ${e.what}`, e.sessionId);
    }),
    // v1.3 B: a scheduled message went out (the notifications setting, like Needs you).
    api.on('scheduledSent', (e) => {
      if (!settings.value.notifications) return;
      if (visible(e.sessionId)) return;
      if (e.auto) {
        const why = 'the usage limit has reset';
        say(`${e.title} continues`, [e.projectName, why].filter(Boolean).join(' · '), e.sessionId);
        return;
      }
      const text = e.late
        ? `${e.projectName ? `${e.projectName} · ` : ''}sent late: Threadgarden was not running when it was due`
        : e.projectName;
      say(`Scheduled message sent to ${e.title}`, text, e.sessionId);
    }),
    api.on('chatFinished', (e) => {
      if (!settings.value.notifyOnFinish) return;
      if (visible(e.sessionId)) return;
      say(`${e.title} finished — your turn`, e.projectName, e.sessionId);
    }),
  ];
  report(true);
  if (api.status === 'open') serially(catchUp);

  return () => {
    shared.reporters.delete(report);
    for (const off of offs) off();
    clearTimeout(batchTimer);
  };
};
