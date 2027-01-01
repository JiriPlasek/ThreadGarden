import type { ChatRef } from './refs';

/**
 * Each screen has a history entry, so the Android Back gesture and the header
 * button retrace the same path. Only the coordinator arrow adds Threads
 * between Chats and a chat. A dialog has its own entry above its screen.
 */
export type PhoneLevel = 'places' | 'list' | 'threads' | 'chat';

type EntryOptions = { coordinator?: ChatRef; dialog?: boolean };
const DIRECT = ['places', 'list', 'chat'] as const;
const GROUPED = ['places', 'list', 'threads', 'chat'] as const;

export type PhoneHistory = {
  push(level: PhoneLevel, o?: EntryOptions): void;
  replace(level: PhoneLevel, o?: EntryOptions): void;
  back(steps: number): void;
};

export class PhoneNavState {
  level = $state<PhoneLevel>('places');
  /** Present while browsing a group or viewing a chat opened from it. */
  coordinator = $state.raw<ChatRef | undefined>();

  private history: PhoneHistory;
  private dialogEntry = false;
  private closeDialogs: () => void = () => {};
  /** A direct chat replaces the group's entry after we leave a grouped chat. */
  private replacingGroup = false;
  private listeners = new Set<() => void>();

  constructor() {
    // In memory: going back shows the entry below at once.
    const stack: { level: PhoneLevel; coordinator?: ChatRef }[] = [];
    this.history = {
      push: (level, o) => void stack.push({ level, ...o }),
      replace: (level, o) => {
        stack.pop();
        stack.push({ level, ...o });
      },
      back: (steps) => {
        stack.splice(Math.max(0, stack.length - steps));
        const entry = stack.at(-1);
        this.popped(entry?.level, entry?.coordinator);
      },
    };
  }

  bind = (history: PhoneHistory): void => {
    this.history = history;
  };

  onCloseDialogs = (close: () => void): void => {
    this.closeDialogs = close;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private show(level: PhoneLevel, coordinator?: ChatRef): void {
    this.level = level;
    this.coordinator = coordinator;
    for (const listener of this.listeners) listener();
  }

  /**
   * Going down, use any open dialog's entry for the first new screen. Even
   * an alert from Places has Chats on its way back. A direct chat (e.g. an
   * alert or a Recent chat) replaces any previous path through Threads.
   */
  go = (to: PhoneLevel, coordinator?: ChatRef): void => {
    const dialog = this.dialogEntry;
    this.dialogEntry = false;
    const current: readonly PhoneLevel[] = this.coordinator ? GROUPED : DIRECT;
    const from = current.indexOf(this.level);
    if (to === 'chat' && !coordinator && this.coordinator) {
      const steps = from - GROUPED.indexOf('threads') + Number(dialog);
      if (steps > 0) {
        this.replacingGroup = true;
        this.history.back(steps);
      } else {
        this.history.replace('chat');
        this.show('chat');
      }
      return;
    }
    const path: readonly PhoneLevel[] = coordinator ? GROUPED : DIRECT;
    const target = path.indexOf(to);
    if (target < 0) throw new Error('Threads needs a coordinator');
    if (target <= from) {
      const steps = from - target + Number(dialog);
      if (steps > 0) this.history.back(steps);
      return;
    }
    for (let d = from + 1; d <= target; d++) {
      const level = path[d]!;
      const options = coordinator && level !== 'list' ? { coordinator } : undefined;
      if (dialog && d === from + 1) this.history.replace(level, options);
      else this.history.push(level, options);
    }
    this.show(to, coordinator);
  };

  up = (): void => {
    if (this.level !== 'places') this.history.back(1);
  };

  dialogOpened = (): void => {
    if (this.dialogEntry) return;
    this.dialogEntry = true;
    const coordinator = this.coordinator;
    this.history.push(this.level, { dialog: true, ...(coordinator && { coordinator }) });
  };

  dialogClosed = (): void => {
    if (!this.dialogEntry) return;
    this.dialogEntry = false;
    this.history.back(1);
  };

  popped = (level: PhoneLevel | undefined, coordinator?: ChatRef): void => {
    if (this.replacingGroup) {
      this.replacingGroup = false;
      this.history.replace('chat');
      this.show('chat');
      return;
    }
    if (this.dialogEntry) {
      this.dialogEntry = false;
      this.closeDialogs();
      return;
    }
    if (level === 'threads' && !coordinator) {
      this.history.replace('list');
      this.show('list');
      return;
    }
    this.show(level ?? 'places', coordinator);
  };
}

export const phoneNav = new PhoneNavState();
