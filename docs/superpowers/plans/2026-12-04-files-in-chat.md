# Files in a chat — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Browse, read, edit and diff a chat's project files in tabs inside the chat, and show tabs (a chat's, and whole chats) side by side.

**Architecture:** The machine a chat runs on serves `files.*` (protocol 17, `files` capability) scoped to the chat's working folder. The desktop UI gains a per-chat "workspace" (a second tab row: the chat, file tabs, diff tabs; an optional split), a Files panel beside Activity, a lazily loaded CodeMirror 6 editor themed from the look's tokens, and a generic split-panes component used both inside a chat and for whole chats in the top tab row.

**Tech Stack:** zod protocol, Node service (TypeScript), Svelte 5 + Tauri 2 UI, CodeMirror 6 (`@codemirror/*`, `@codemirror/merge`), Rust phone core (relays only).

**Spec:** `docs/superpowers/specs/2026-12-04-files-in-chat-design.md`

## Global Constraints

- Protocol is **17**; remote range **16–18**. The schemas are fixed by Task 0 (`packages/protocol/src/files.ts`, `methods.ts`, `events.ts`): implement them, don't reshape them. If a schema truly must change, change it in your branch with its tests and say so in the PR.
- Every `files.*` path is relative to the chat's working folder, `/` separators, `''` = the folder. Resolve with realpath; outside → `OUTSIDE_PROJECT`.
- Limits: `FILE_TEXT_MAX` 5 MB, `FILE_IMAGE_MAX` 10 MB, `FILE_LIST_MAX` 5000, `FILE_WATCH_MAX` 100.
- Error codes: `FILES_ERRORS` only.
- An older machine (no `files` capability) → the UI says "Not supported on ‹machine›. Update Threadgarden there."
- The editor loads lazily (dynamic import on first file tab); the chat view's bundle must not grow by CodeMirror.
- Works on Windows (WebView2), Linux (WebKitGTK), macOS, Android. Machine names in tests: `wobble`, `wobbletron`.
- Copy: short, plain sentences. House rules: `~/projects/tg-agent-norms.md` (except: the protocol bump to 17 is done and allowed).

## Review Focus

1. **Saving over a newer file** — Claude edits `a.ts` while the user has unsaved edits: Save must be refused (`CHANGED_ON_DISK`) and the tab must show "Changed on disk" with Reload / Keep mine; never a silent overwrite. Test: service `files.write` with a stale version; UI test with a fake api answering `CHANGED_ON_DISK`.
2. **Symlink escape** — a symlink inside the project pointing to `/etc` or `~`: listing may show it, but read/write through it → `OUTSIDE_PROJECT`. Test in the service.
3. **CRLF and non-UTF-8 files on Windows** — a CRLF file saved after an edit stays CRLF; a Latin-1 file opens read-only (`lossy`) and can't be saved. Tests in the service and the UI.
4. **Huge folders and files** — `node_modules` with 50k entries, a 40 MB log: listing truncates at 5000 with `truncated`, reading answers `TOO_LARGE`, the UI stays responsive. Test in the service; UI shows the note.
5. **Unsaved edits on close** — closing a file tab, a chat tab, Ctrl+W, or the app with unsaved edits asks first. UI tests for tab close and Ctrl+W.

---

### Task 0 (done, lead): protocol 17 foundation

Branch `feat/files-foundation`: `packages/protocol/src/files.ts` (schemas, `FILES_CAPABILITY`, `FILES_ERRORS`, limits), `files.*` methods and `files.changed` event, `PROTOCOL_VERSION` 17, range 16–18 (TS, core, Tauri), core `REFUSED` gains `files.*`, fixtures, this plan and the spec. Merged first; every other task branches from it.

### Task A: `/loop` warnings (rides protocol 17)

**Files:** `packages/protocol/src/move.ts` (`MoveBusySchema` gains `'loop'`), service move/update busy checks (find where `'command'` busy reason is computed: `grep -rn "'command'" packages/service/src`), `packages/service/src/chat/schedule.ts` (what loops are pending per chat), the desktop's move dialog and machine-update confirm copy.

**Interfaces:** Produces `'loop'` in `MoveBusy`; a chat with a pending `/loop` wake-up (or cron) reports it.

- [ ] Failing service test: a chat with a pending `/loop` wake-up → `move.check` (or the move start) reports busy `'loop'`; machine update's running-work list includes it.
- [ ] Implement; UI copy: "A /loop is running in this chat. Moving it stops the loop." and in the update confirm "‹n› /loop(s) will stop."
- [ ] Protocol test for the enum; desktop test for the copy. Vault context: the `/loop` fix (0.12.0, #64) and its deferred follow-up.
- [ ] PR to `main`.

### Task B: the service serves `files.*`

**Files (create):** `packages/service/src/files/project-path.ts`, `listing.ts`, `content.ts`, `changes.ts`, `watch.ts`; `packages/service/src/server/handlers/files.ts` (extend: today it only has `files.suggest`); migrations for the start-commit and baseline tables (`packages/service/src/history/migrations.ts`); tests under `packages/service/test/files/`. **Modify:** `main.ts` (register, add `FILES_CAPABILITY` to both `hello` capability lists), the mock service (`src/testing/mock-main.ts` and its corpus) so a few mock chats have a real sample project folder on disk (a small TS project with `src/`, a CRLF file, an image, a `.gitignore`d `dist/`, a git repo with one commit and one uncommitted change), for the UI's e2e.

**Interfaces (produces):**
- `resolveInProject(cwd: string, rel: string): Promise<{ abs: string; rel: string }>` — throws `ServiceError(FILES_ERRORS.outsideProject | notFound …)`.
- Handlers for every `files.*` method per the schemas; `files.changed` emitted to the connection(s) that watch the path.
- Version string: `${mtimeMs}:${size}:${sha1-8}` (opaque to clients).
- Writes via `replaceFile` (`packages/service/src/replace-file.ts`, #89) through a temp file in the same folder.
- gitignore: `git check-ignore --stdin` in the folder when it is a repo (batch per listing), else none; always ignored: `.git`, `node_modules`.
- Changes: **edited** = the chat's (and its sub-agents' sidechain) `Edit`/`MultiEdit`/`Write`/`NotebookEdit` and Codex file-change items, paths inside `cwd`, worktree paths (`.claude/worktrees/` or any nested git worktree) excluded; **sinceStart** = `git diff --name-status <start>` + untracked (`git ls-files --others --exclude-standard`), start commit stored per chat on first turn or first `files.changes` call (`since` = that time). Baselines per the spec's order; snapshot = the service stores a file's content in a table the first time it sees a live edit tool call for it (before the tool runs: on the `tool_use` item; if the content already changed, the snapshot is unknown).
- Watch: per connection, per chat, `fs.watch` on each watched file's parent folder (debounced 150 ms), dropped on disconnect and on `files.watch` with fewer paths.

- [ ] Failing tests first for each Review Focus item 1–4 (stale version, symlink escape, CRLF round trip, lossy read, huge folder truncation, TOO_LARGE), then list/read/write/changes/baseline/watch happy paths on a temp project (clean up temp dirs in `afterEach`).
- [ ] Implement module by module; handlers; capability; mock project folder.
- [ ] Service typecheck, lint, tests; PR to `main`.

### Task C: files UI (workspace row, Files panel, file and diff tabs)

**Files (create):** `apps/desktop/src/lib/state/workspaces.svelte.ts` (per chat: `tabs: WorkspaceTab[]`, `active: string`, `split: { tabs: string[]; sizes: number[] } | null`; persisted in `uiState` key `workspaces` keyed by chat key; drop gone chats), `apps/desktop/src/lib/components/chat/ChatTabRow.svelte`, `apps/desktop/src/lib/components/files/FilesPanel.svelte`, `FileTab.svelte`, `DiffTab.svelte`, `apps/desktop/src/lib/editor/` (`load.ts` dynamic import, `theme.ts` from CSS tokens, `languages.ts`). **Modify:** `ChatHeader.svelte` (Files button + ⋯ item), `ChatView.svelte` (right side = Activity or Files; the tab row; render the active tab), `settings.svelte.ts` (`filesOpen` like `activityOpen`, `showHiddenFiles`), `shortcuts.ts` (Files toggle; Save; Ctrl+W/Ctrl+Tab rules), the phone layout (`components/phone/`).

**Interfaces (produces, for Task E):**
```ts
type WorkspaceTab =
  | { id: 'chat'; kind: 'chat' }
  | { id: string; kind: 'file'; path: string }
  | { id: string; kind: 'diff'; path: string; source: 'edited' | 'sinceStart' };
class WorkspacesState {
  of(chatKey: string): Workspace; // created on demand
}
type Workspace = {
  readonly tabs: WorkspaceTab[]; readonly active: string; split: { tabs: string[]; sizes: number[] } | null;
  open(tab: Omit<WorkspaceTab, 'id'>): string; activate(id: string): void; close(id: string): Promise<boolean>; // false if the user kept unsaved edits
  move(id: string, before: string | null): void; dirty(id: string): boolean;
};
```
**Consumes:** Task 0 schemas; Task B for e2e only (until then, unit/component tests with a fake api).

- [ ] Failing tests: workspace state (open focuses an existing tab, chat tab fixed first, persistence round trip, gone chats dropped); FileTab (dirty marker, Save sends `files.write` with the read's version and eol, `CHANGED_ON_DISK` → bar with Reload/Keep mine, `files.changed` reload when clean, lossy → read-only, image, binary note); DiffTab (baseline kinds); FilesPanel (tree, hidden toggle, Changed two sections, filter, keyboard, not-supported text); close with unsaved asks (Review Focus 5).
- [ ] Implement; editor lazily loaded; theme from tokens so each look carries through (check two dark and two light looks by screenshot).
- [ ] After Task B is on `main`: merge `main`, add Playwright e2e (open Files, open a file, edit + save, a change on disk reloads, a diff tab, persistence after reload, the phone sheet).
- [ ] Full checks; PR to `main`.

### Task D: split panes + whole chats side by side (top row)

**Files (create):** `apps/desktop/src/lib/components/layout/SplitPanes.svelte` (2–3 panes; `sizes` fractions summing to 1; dividers `role="separator"` with arrow-key resizing; drag with pointer capture; min pane width 280 px; double-click equalises), state for the top split in `tabs.svelte.ts` (`split: { keys: string[]; sizes: number[]; focused: string } | null`, saved with the `tabs` uiState), selection (Ctrl/Cmd+click) in `TabsBar.svelte`, rendering several `ChatView`s in the main layout. **Modify:** shortcuts/focus so "the chat" = the focused pane; window title.

**Interfaces (produces, for Task E):**
```ts
// SplitPanes.svelte props
{ count: 2 | 3; sizes: number[]; onSizes: (sizes: number[]) => void; pane: Snippet<[number]>; label?: string }
```
- [ ] Failing tests: SplitPanes (drag changes sizes within min width, keyboard, double-click equalises); TabsState split (select with Ctrl+click, Side by side with 2–3, click outside replaces focused, close removes pane, Analytics can't join, persistence); e2e: two chats side by side, drag the divider, reload keeps it, unsplit.
- [ ] Implement; full checks; PR to `main`.

### Task E: side by side inside a chat (after C and D merge)

**Files:** `ChatTabRow.svelte` (Ctrl+click selection, Side by side button, right-click menu item), `ChatView.svelte` (render `SplitPanes` over the workspace split; Files panel stays at the right of the whole split; opening a file goes to the focused pane), pause the chat's split while the top row is split.

- [ ] Failing tests: select 2–3 tabs → split; chat tab can be in it; click outside the split replaces the focused pane; paused while chats are side by side and restored after; persistence; Ctrl+W / Ctrl+Tab rules from the spec.
- [ ] e2e: chat + file side by side, edit in the file pane while the chat pane works.
- [ ] Full checks; PR to `main`.

### Task F (lead): integration

- [ ] Full e2e locally, the docs (`docs/architecture.md` "Files in a chat", "Side by side"; README feature lines; `docs/phone.md` if needed), screenshots of every new screen in two looks, an independent whole-feature review, fixes. Then the owner's hand test on the Windows dev build and the release (0.15.0, protocol 17: every device updates).
