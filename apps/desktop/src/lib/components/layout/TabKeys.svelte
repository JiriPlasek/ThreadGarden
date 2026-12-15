<script lang="ts" module>
  import type { AppState } from '#lib/state/context.js';

  /** A new chat (Ctrl/Cmd+N, "+"): in the selected project, on its machine (This PC's when it names none). */
  export const startNewChat = (app: Pick<AppState, 'places' | 'scopes' | 'interaction'>): void => {
    const sel = app.places.selected;
    const scope =
      sel.kind === 'project'
        ? app.scopes.get(sel.machineId ?? app.scopes.local().machineId)
        : undefined;
    const project =
      sel.kind === 'project'
        ? scope?.places.projects.find((p) => p.projectId === sel.projectId)
        : null;
    app.interaction.openNewChat(project?.path ?? null, scope?.machineId ?? null);
  };
</script>

<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import { isUtilityTab } from '#lib/state/tabs.svelte.js';
  import { CHAT_TAB } from '#lib/state/workspaces.svelte.js';

  /**
   * The window's tab keys (every key is listed in `shortcuts.ts`), heard once
   * whatever the groups: Ctrl/Cmd+N starts a chat (in the focused group);
   * Ctrl/Cmd+W closes the focused group's active tab, or the focused chat's
   * file or diff tab when one is in front; Ctrl+Tab goes through the focused
   * group's tabs (or the focused chat's own group while a file or diff tab is
   * in front). The focused chat's own groups: Ctrl/Cmd+\ splits its active
   * tab right, Ctrl/Cmd+Alt+Left/Right move it to the previous or next group
   * (past the last: a new one on the right), Ctrl/Cmd+1 to 4 focus a group.
   */
  const app = useApp();
  const { tabs, workspaces } = app;

  /** The focused chat's own tabs, when it has any besides the chat. */
  const focusedWorkspace = () => (tabs.active ? workspaces.find(tabs.active) : undefined);

  const groupKeys = (e: KeyboardEvent): boolean => {
    const w = focusedWorkspace();
    if (!w) return false;
    const digit = /^Digit([1-4])$/.exec(e.code);
    if (!e.altKey && !e.shiftKey && (e.code === 'Backslash' || e.key === '\\')) {
      e.preventDefault();
      if (w.layout.canSplit(w.active, w.layout.focused, 'right')) {
        w.splitTab(w.active, 'right');
        w.layout.requestFocus();
      }
      return true;
    }
    if (e.altKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      if (w.layout.moveToNeighbour(e.key === 'ArrowLeft' ? -1 : 1)) w.layout.requestFocus();
      return true;
    }
    if (!e.altKey && !e.shiftKey && digit) {
      e.preventDefault();
      if (w.layout.focusNth(Number(digit[1]))) w.layout.requestFocus();
      return true;
    }
    return false;
  };

  const onWindowKey = (e: KeyboardEvent): void => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.defaultPrevented) return;
    // A modal dialog (rename, confirmation) owns the keyboard while it is open.
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    if (groupKeys(e)) return;
    if (e.altKey) return;
    const w = focusedWorkspace();
    if (e.key.toLowerCase() === 'n' && !e.shiftKey) {
      e.preventDefault();
      startNewChat(app);
    } else if (
      e.key.toLowerCase() === 'w' &&
      !e.shiftKey &&
      tabs.layout.active &&
      isUtilityTab(tabs.layout.active)
    ) {
      e.preventDefault();
      tabs.close(tabs.layout.active);
    } else if (e.key.toLowerCase() === 'w' && !e.shiftKey && tabs.active) {
      e.preventDefault();
      // A file or diff tab of the chat is in front: that tab closes (files in a chat).
      if (w && w.active !== CHAT_TAB) void w.close(w.active);
      else tabs.close(tabs.active);
    } else if (e.key === 'Tab' && e.ctrlKey && w && w.active !== CHAT_TAB) {
      e.preventDefault();
      const ids = w.layout.focusedGroup.tabs.map((t) => t.id);
      const n = ids.length;
      w.activate(ids[(ids.indexOf(w.active) + (e.shiftKey ? -1 : 1) + n) % n]!);
    } else if (e.key === 'Tab' && e.ctrlKey) {
      const g = tabs.layout.focusedGroup;
      const ids = g.tabs.map((t) => t.id);
      if (ids.length < 2) return;
      e.preventDefault();
      const n = ids.length;
      tabs.activate(ids[(ids.indexOf(g.active) + (e.shiftKey ? -1 : 1) + n) % n]!);
    }
  };
</script>

<svelte:window onkeydown={onWindowKey} />
