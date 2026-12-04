/**
 * The desktop window's title names the chat in front: the active tab's, or
 * the focused pane's when chats are side by side ("‹chat› — Threadgarden").
 * Plain "Threadgarden" without one (no tabs, the Analytics view, a title not
 * known yet). The phone has no window title.
 */
import { untrack } from 'svelte';
import { knownChatTitle } from './components/phone/chat-title';
import { quietly } from './state/api';
import type { Scopes } from './state/scope';
import type { TabsState } from './state/tabs.svelte';

export const APP_TITLE = 'Threadgarden';

export const windowTitle = (chat: string | null): string =>
  chat ? `${chat} — ${APP_TITLE}` : APP_TITLE;

export type WindowTitleDeps = {
  tabs: Pick<TabsState, 'active' | 'analyticsShown'>;
  scopes: Pick<Scopes, 'get'>;
  /** Sets the title (`setWindowTitle` in the app). */
  set: (title: string) => Promise<void> | void;
};

/** Keeps the title up to date (each change set once); returns a function that stops it. */
export const followWindowTitle = (deps: WindowTitleDeps): (() => void) => {
  let told: string | null = null;
  return $effect.root(() => {
    $effect(() => {
      const key = deps.tabs.analyticsShown ? null : deps.tabs.active;
      const title = windowTitle(key ? (knownChatTitle(deps.scopes, key) ?? null) : null);
      untrack(() => {
        if (title === told) return;
        told = title;
        quietly((async () => deps.set(title))());
      });
    });
  });
};
