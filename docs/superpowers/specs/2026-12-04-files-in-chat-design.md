# Files in a chat: browse, read, small edits, side by side

Asked and designed 2026-12-04 with the owner. Vault: To decide → "Project code" (A file browser, B changes view, C editing), all three together.

## Why

The owner wants to **browse and read** a chat's project files without leaving Threadgarden, mainly to look at code while chatting and to check what Claude did, and **sometimes make small changes**. It is not meant to be a full IDE, but it must not feel limiting for basic work: reading comfortably, searching in a file, fixing a line, saving.

## Goals

- A **Files** button in the chat header, next to the Activity button, opens a **file browser** for the chat's project (its working folder), on the machine the chat runs on (This PC, wobbletron, a Windows worker).
- Clicking a file opens it as a **tab inside the chat**: a **second row of tabs** under the chat tabs, belonging to the selected chat. The **chat itself is always the first tab** of that row.
- Files are shown with highlighting in the current look's colours, with search in the file, and can be **edited and saved** (small edits).
- **Changed:** the files this chat touched, each opening as a **diff tab** (before the chat's first edit vs now).
- **Side by side:** Ctrl+click several tabs of the second row, then **Side by side**: they show next to each other with **draggable dividers**.
- **Side by side for the chat tabs too:** the same for the existing top row of chat tabs, so two or three chats show next to each other.

## Non-goals

- IDE features: autocomplete, language servers, go to definition, refactoring, multi-file search and replace, a terminal (the chat's `!` commands already exist), git staging or commits.
- Creating, renaming, deleting or moving files and folders from the browser (Claude or the editor does that). Could come later.
- Side by side on the phone.

## Anti-goals

- Overwriting a change Claude (or anyone) made to a file without the user seeing it. Every save is checked against the version the user opened.
- A heavy app: the editor loads only when a file is first opened; nothing slows the chat view.
- Reaching outside the chat's project: reading and saving stay inside the chat's working folder.
- Breaking older machines: a machine without the new methods says "Not supported on ‹machine›. Update Threadgarden there." (as #94).

## Approaches considered

1. **CodeMirror 6 for viewing, editing and diffs (chosen by the owner).** One component; draws only what's on screen (fine for large files); search built in; `@codemirror/merge` gives inline and side-by-side diffs; themed from the look's tokens. Costs one new dependency (a few hundred KB, lazily loaded); highlighting differs slightly from Shiki's in chat code blocks.
2. Shiki to read, CodeMirror only on Edit: reading matches chat code blocks, but two components, a visible switch, slow on long files, and diffs still need CodeMirror. Rejected.
3. Monaco: most features, several MB, heavy on the phone, far beyond "basic stuff". Rejected.

## Design

### Layout (owner's)

```
┌ [chat 1] [chat 2] [chat 3] ─────────────────────────────── 🔍 + ┐   ← chat tabs (as today)
│ Summary 993 …                          ⋯  Activity  Files       │   ← chat header
├ [💬 Chat] [greet.ts] [● config.json] [⇄ greet.ts] ──────────────┤   ← the chat's own tabs (new)
│ 💬 Chat                 ┃ greet.ts                 │ Files       │
│ …messages…              ┃ 1 import { log } …       │ CHANGED     │
│                         ┃ 2 export const greet …   │  ⇄ greet.ts │
│ composer                ┃          [Save] [Open ↗] │ ▸ src       │
└─────────────────────────┸──────────────────────────┴─────────────┘
```

- **Files button**: in the chat header next to the Activity button (and in the header's ⋯ menu as "Show files"/"Hide files"), with a shortcut beside the Activity one (builder picks a free combo, listed in the shortcuts dialog). It opens the **Files panel** on the right, in the place of the Activity panel: the right side shows Activity or Files, one at a time; each button switches to its panel or closes it when it is already shown. Narrow chat panes get it as the same overlay drawer Activity uses. Whether it is open is remembered like `activityOpen`.
- **The chat's tab row** (second tier) appears under the chat header. With no file tabs it is not shown (the chat looks as today); it appears once a file tab is open, with **💬 Chat** first. The chat tab can't be closed or moved off first place; file tabs can be closed (×, middle click), dragged to reorder (reuse `dragScroll`'s reorder from #107), and have a right-click menu (Close, Close others, Close to the right, Side by side, Open in editor).
- **Tab kinds:** a **file** tab (name; full path on hover; ● while unsaved) and a **diff** tab (⇄ name). Opening a file already open focuses its tab instead of opening another. A file of the same name in two folders shows enough of the path to tell them apart.
- **Remembered per chat** across restarts: the open tabs, their order, the active tab, and the split (which tabs, divider positions). Stored on the local service with `uiState`, keyed by chat key (`machineId/sessionId`), like the chat tabs; entries for chats that are gone are dropped. Unsaved edits are not remembered (closing the app with unsaved edits asks, like a tab close).

### Files panel

- A tree of the chat's working folder (the chat's `cwd`), folders first, lazily expanded. **Gitignored** entries and `node_modules`/`.git` are hidden; **Show hidden** reveals them (remembered).
- **Changed** at the top: the files this chat edited (see Changes), most recent first, each with a small marker of the kind (edited / new). Clicking one opens its diff tab; a second action opens the file itself.
- A filter box at the top filters by name (folders that contain matches stay open). Keyboard: arrows move, Enter opens, Right/Left expand/collapse.
- Shows "Not supported on ‹machine›. Update Threadgarden there." when the machine lacks the methods, and the usual unreachable state when the machine is off.

### File tab (viewer and editor, CodeMirror 6)

- Opens read-ready and editable at once (no separate Edit mode): typing marks the tab ● unsaved. **Save** (Ctrl/Cmd+S and a button) writes the file; **Revert** drops the edits.
- Highlighting by file type (CodeMirror language packages for the common languages: TS/JS, Svelte/HTML, CSS, JSON, Markdown, Python, Rust, YAML/TOML, shell; others plain), line numbers, soft wrap toggle, search (Ctrl/Cmd+F), go to line. Colours from the look's tokens (`--background`, `--foreground`, the code tokens #108 added), so every look carries through.
- **Open in editor** (↗): opens the file in the system's default app. Only for files on This PC (hidden otherwise). Builder may reuse whatever MrCoft's #62 adds for opening local files if it has merged, else a small Tauri command.
- **Images** (png, jpg, gif, webp, svg) show as an image, not text. **Binary or too large** files (over the read limit) show a short note with Open in editor where available.
- **When the file changes on disk** (Claude edited it, or anything else): with no unsaved edits the tab reloads silently and keeps the scroll position; with unsaved edits it shows a bar "Changed on disk" with **Reload** (drop mine) and **Keep mine** (the next Save overwrites, after a confirm). A deleted file shows "Deleted on disk"; Save recreates it after a confirm.
- **Save is checked**: the save carries the version the user loaded (e.g. mtime + size, or a content hash); if the file changed since, the service refuses (`CHANGED_ON_DISK`) and the tab shows the bar above instead of writing.
- Line endings and the encoding are kept as they were (UTF-8 expected; a file that isn't valid UTF-8 opens read-only with a note).

### Diff tab (Changed)

- Shows the file **before the chat's first edit to it** vs **now**, with `@codemirror/merge`: unified by default, a toggle for side by side (old | new). Read-only; an **Open file** action opens the file tab.
- Updates when the file changes on disk.

### Changes: what "this chat touched" means

Owner's decision (after the builder check): **two sections**, because Claude often works through sub-agents in worktrees whose work is merged into the main folder later, so the chat's own edits alone can be nearly empty after a big job.

- **Edited in this chat:** files changed by the chat's edit tool calls, **its sub-agents' included** (Claude's sidechain logs, Codex sub-agent threads): Claude's `Edit`, `MultiEdit`, `Write` (and `NotebookEdit`), Codex's patch/file-change items. Paths resolved against the chat's `cwd`; only files inside it. Edits inside a worktree folder (for example `.claude/worktrees/…`) are left out of this section: that work shows in the next one once merged.
- **Changed since this chat started (git):** for a chat whose folder is a git repo, everything that differs between the commit checked out when the chat started and the folder now (committed since, plus uncommitted), whoever did it: merged worktree work, pulls, the owner's own edits. Diffs in this section compare that start commit with now. The start commit is recorded when the service first sees the chat (its first turn, or the first time the list is asked for an older chat, in which case the section says "since ‹date›" using that moment); builder's call how, as long as it survives restarts. Not a repo: the section is not shown. Long lists collapse with a count.
- For **Edited in this chat**, the **baseline** ("before the chat's first edit") is the file's content just before the first such edit. Builder's call how to get it robustly; in order of preference: the transcript's record of the original file where the agent records one; else a snapshot the service takes when it sees the first edit of a file in a live turn; else the last committed version in git (`HEAD`) for files in a repo; else none (a new file's baseline is empty; an unknown baseline shows the file with a note "No earlier version known").
  - The transcript's record of the original is only kept for edits the service saw live (a saved transcript drops it, and a later edit's record holds that edit's input, not the original). Older edits fall back to git: the chat's start commit, or `HEAD` when none is recorded.
- Works for chats on any machine (computed by that machine's service) and for moved chats (paths relative to the chat's `cwd`).

### Side by side

- In the chat's tab row, **Ctrl/Cmd+click** toggles tabs into a selection (shown highlighted); with two or three selected, a **Side by side** button appears at the end of the row (also in the right-click menu). Up to **3 panes**.
- Any tabs can be split, the chat tab included (chat + file is the main case). Each pane keeps working fully (the chat pane is the normal chat view with its composer).
- **Dividers** drag to resize (min width per pane so nothing collapses); a double-click on a divider makes the panes equal. Clicking a tab that is in the split focuses its pane; clicking a tab outside the split replaces the focused pane's tab. **Unsplit** (button, and closing all but one pane) returns to one pane. Remembered per chat (see above).
- The Files panel stays on the right of the whole split; opening a file from it opens it in the focused pane (as a new tab).

### Side by side for the chat tabs (top row)

Asked by the owner during the design: the same feature for the existing chat tabs.

- In the top tab row, **Ctrl/Cmd+click** toggles chat tabs into a selection; with two or three selected, **Side by side** appears (end of the row, and the chat tab's right-click menu). Up to **3 chats**, draggable dividers, double-click equalises, **Unsplit** returns to one, as in the chat's own split. The Analytics tab can't join a split.
- Each pane is a **whole chat view**: its header, its own tab row (file tabs), its right panel and its composer. A pane narrower than the existing overlay threshold shows Activity/Files as the overlay drawer it already uses for narrow chat panes.
- **One level of split at a time:** while chats are side by side, each chat's own split is paused (its tab row still switches between its tabs, one at a time); unsplitting the chats brings each chat's own split back.
- Clicking a chat tab that is in the split focuses its pane; clicking one outside the split replaces the focused pane's chat. Closing a chat tab that is in the split removes its pane.
- Keyboard focus, shortcuts that act on "the chat" (send, Esc, rename…) and the window title follow the focused pane.
- **Ctrl+W / Ctrl+Tab** (my call after the builder check): when a file or diff tab is focused, Ctrl+W closes that tab (asking first if unsaved) and Ctrl+Tab cycles the chat's own tab row; otherwise both act on the chat tabs as today. Closing a chat tab whose file tabs have unsaved edits asks first.
- Remembered across restarts with the chat tabs (`uiState` key `tabs`), dropped for chats that are gone.
- Not on the phone.

### Phone

- The Files panel (full-screen sheet, like the phone's other panels), file tabs and diff tabs work, one at a time; no side by side; editing works with the phone keyboard. Open in editor is hidden.

### Service and protocol

New methods, served by the machine the chat runs on (the desktop routes them like other per-chat methods, the phone core relays them):

- `files.list { sessionId, path }` → the entries of a folder inside the chat's `cwd`: name, kind (file/folder/symlink), size, mtime, ignored (gitignore). Errors: `NOT_FOUND`, `NOT_A_FOLDER`, `OUTSIDE_PROJECT`, `PERMISSION`.
- `files.read { sessionId, path }` → content (UTF-8 text) or a binary/image marker (images as base64 up to a cap), size, version. A read limit (builder's call, around 5 MB; larger → `TOO_LARGE`). Errors as above plus `TOO_LARGE`.
- `files.write { sessionId, path, content, version }` → new version. Refuses `CHANGED_ON_DISK` when the file's version differs from `version` (`version: null` = expect the file not to exist). Writes atomically (temp file + rename, with the Windows retry from #89, `replaceFile`). Errors plus `OUTSIDE_PROJECT`, `PERMISSION`.
- `files.changes { sessionId }` → the touched files with kind and baseline availability; `files.baseline { sessionId, path }` → the baseline content (or none).
- Change notification: the client subscribes to the files open in its tabs (e.g. `files.watch { sessionId, paths }` / `files.unwatch`, or a per-connection set), and gets `files.changed { sessionId, path, version | deleted }` events; the service watches only those files (cheap; no project-wide watch). Builder's call on exact shape.
- **Scope check** on every call: the path is resolved (symlinks too) and must stay inside the chat's `cwd` (realpath), else `OUTSIDE_PROJECT`. Paired devices already run agents on the machine, so this is about mistakes, not a new trust boundary.
- **Protocol 17**: a bump (`PROTOCOL_VERSION` 17; `REMOTE_PROTOCOL_RANGE` keeps ±1, so a 16 machine stays reachable and only says "Not supported" for files). **Owner's decision:** the deferred `/loop` warnings (vault: Now → "Follow-ups of the `/loop` fix": Move and machine update warn about a running `/loop`, a new move busy reason) ride the same bump, as a separate small PR merged before this feature, so one update covers both.
- The phone core (Rust) passes the new methods through its relay like other chat methods; the core's contract test is updated.

## Constraints

- Svelte 5 + Tauri 2 desktop and Android UI (`apps/desktop`), Node service (`packages/service`), zod protocol (`packages/protocol`), Rust core for the phone (`apps/desktop/src-tauri/core`).
- Works on Windows (WebView2), Linux (WebKitGTK), macOS, Android.
- The existing chat view, Activity panel, tab strip (#97/#107 drag behaviours), looks (#106/#108/#109) and keyboard shortcuts keep working.
- Copy style: short, plain sentences, like the rest of the app.

## Left to the builder

- Exact CodeMirror packages and the language set; the theme mapping from look tokens.
- The baseline mechanism (within the order above) and the watch mechanism.
- Event/method shapes beyond what is written, shortcut combos, read limit, image cap.
- How the second tab row and the split are structured in Svelte (likely a per-chat "workspace" state beside `TabsState`).
- Whether to ship in steps behind one branch (e.g. service + viewer first, then editing, then split) as long as the merged result is the whole design.
