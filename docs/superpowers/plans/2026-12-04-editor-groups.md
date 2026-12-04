# Editor groups, IDE comforts, Claude in Threadgarden — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VS Code / Neovim-style editor groups at both tab levels, VS Code keys and format on save, a resizable side panel and file icons, and chats that can point the user at files and receive editor selections.

**Architecture:** A generic `Layout<T>` (split tree, groups as leaves) and one `GroupView` with pointer-driven drop zones, used for the top-level chat tabs and for each chat's own tabs, replacing #116/#119's pick-and-split. A `files.format` service method (protocol 17, still unreleased) behind format on save. An in-process `threadgarden` MCP server and a system-prompt append for chats the service runs; suggestion cards and path links in the chat; Add to chat from the editor.

**Tech Stack:** Svelte 5 + Tauri 2, CodeMirror 6, Node service, Claude Agent SDK (`mcpServers` SDK server, `systemPrompt` preset `append`), zod protocol.

**Spec:** `docs/superpowers/specs/2026-12-04-editor-groups-design.md` (and its base, `2026-12-04-files-in-chat-design.md`).

## Global Constraints

- Protocol stays **17** (unreleased): additions only, no bump. Range 16–18.
- At most **4 groups per level**; min group **280 px wide, 160 px tall**; narrower → only the focused group shows (others mounted, `hidden`).
- A tab exists **once per level** and moves; the Chat tab can't close and exists once; levels never exchange tabs.
- Nothing opens or is sent to Claude without the user's action (suggestions are cards; Add to chat is explicit).
- Format: project's installed tools only (never `npx`/downloads), node tools via node + the package's bin script, 10 s limit, output ≤ `FILE_TEXT_MAX`, line endings kept, `FORMAT_FAILED` on error.
- Keys on physical codes (`event.code`); Mod = Ctrl / ⌘. Ctrl+K stays the quick switcher (inside an editor it waits ≤ 1 s for S).
- No phone groups; everything else works on the phone as the spec says.
- House rules: `~/projects/tg-agent-norms.md` (except: protocol 17 additions are allowed). Machine names in tests: `wobble`, `wobbletron`.

## Review Focus

1. **Drag on Windows/WebView2 and touchpads** — a drag that starts on a tab's close button, a drag released over the Files panel or outside the window, Esc mid-drag, a drag while the chat streams: no stuck ghost, no tab lost, no accidental split. Test: GroupView pointer tests (cancel paths) + e2e drag to each edge and back.
2. **Migration of saved layouts** — a #116 top split, a #119 chat split, stale keys, a stored layout with 5 groups or a group with no tabs: restore to a valid layout, never a blank pane. Test: layout restore unit tests with each shape.
3. **Unsaved edits through group moves** — moving a dirty file tab between groups, closing a group, collapsing a split, a group hidden by narrow width: edits kept, close still asks. Test: workspace layout tests with a dirty FileDoc.
4. **Formatter surprises** — a project with Prettier and ESLint where ESLint's fix conflicts, a formatter that hangs, prints to stderr but exits 0, a CRLF file, a file in an ignored folder, a Windows `node_modules/.bin/*.cmd`: never a hang, never a lost edit, line endings kept. Test: service format tests with fake tools + a real Prettier fixture if available.
5. **Suggestion paths** — `suggest_open` with `..`, an absolute path outside the folder, a path that doesn't exist, a huge line number: refused or a clear note, never opens outside. Test: tool handler tests; link detection tests.

---

### Task 0 (lead): protocol 17 additions

**Files:** `packages/protocol/src/files.ts` (`FILES_FORMAT_CAPABILITY = 'files-format'`, `FILES_ERRORS.formatFailed = 'FORMAT_FAILED'`), `methods.ts` (`files.format {sessionId, path, content ≤ FILE_TEXT_MAX, eol: 'lf'|'crlf'}` → `{content: string | null, tools: string[]}`), `version.ts` note, core `REFUSED` (+`files.format`), fixtures, tests (schemas list, files.test).

- [ ] Failing protocol test for the method and the error code; implement; regenerate core fixtures (`THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract`); all checks; PR, merge first.

### Task G: editor groups at both levels

**Files (create):** `apps/desktop/src/lib/state/layout.svelte.ts` (generic model + operations + `checkedLayout` restore), `components/layout/GroupView.svelte` (tab row slot, content slot, drop zones), `components/layout/LayoutView.svelte` (renders a `Layout` recursively with `SplitPanes`, extended to `dir: 'column'`), `lib/layout/drag.svelte.ts` (pointer drag controller, one per level). **Modify:** `tabs.svelte.ts` (chat tabs → `Layout<ChatTab>`, focused group, migration from `split`), `TabsBar.svelte` (one tab row per group; remove Ctrl+click pick and Side by side/Unsplit), the main layout that renders chats, `workspaces.svelte.ts` (`Layout<WorkspaceTab>`, `lastEditorGroup`, migration from #119 `split`), `ChatTabRow.svelte`, `ChatView.svelte` (render the chat's layout; the chat element still made once and moved), `shortcuts.ts` (Ctrl+\, Ctrl+Alt+←/→, Ctrl+1…4; remove pick shortcuts), `SplitPanes.svelte` (column direction, min height).

**Interfaces (produces, for Tasks F, K, C):**
```ts
type Layout<T> = Group<T> | Split<T>; // see spec §1
class LayoutState<T extends { id: string }> {
  readonly root: Layout<T>; readonly focused: string; // group id
  open(tab: T, opts?: { group?: string }): void; // focuses an existing tab wherever it is
  close(id: string): void; move(id: string, to: { group: string; index?: number }): void;
  split(id: string, group: string, edge: 'left' | 'right' | 'top' | 'bottom'): void;
  focus(group: string): void; groupOf(id: string): string | null;
}
// workspaces.svelte.ts
Workspace.openFromChat(tab: NewTab, at?: { line: number; endLine?: number }): void; // last editor group, else a tab in the chat's group
```
- [ ] Failing tests first: layout operations (open/close/move/split/collapse/limits/equalise), restore + migration (Review Focus 2), dirty docs through moves (RF 3), drag controller cancel paths (RF 1), keys per level, `openFromChat` routing, phone has no groups.
- [ ] Implement; e2e: drag a chat tab to each edge, drag a file tab inside a chat to the right and back, nested row+column, reload keeps both levels, narrow window, Ctrl+\ / Ctrl+Alt+→. Replace `split.spec.ts` / `split-in-chat.spec.ts` with the new behaviour.
- [ ] Screenshots dark/light (two levels split, drag preview, narrow); full checks; PR.

### Task F: format on save

**Files:** service `packages/service/src/files/format.ts` (detection + running), handler in `server/handlers/files.ts`, capability in `hello`; desktop `lib/files/file-doc.svelte.ts` (save → format → apply as one undo step → write; Shift+Alt+F; Ctrl+K S inside the editor with the 1 s wait), `settings.svelte.ts` (`formatOnSave`, default true) + Settings UI line, a quiet note on failure; phone file sheet saves the same way.

**Interfaces:** consumes Task 0's `files.format`. Produces `FileDoc.format(): Promise<void>` and `FileDoc.save({ format?: boolean })`.

- [ ] Failing service tests: detection per ecosystem (Biome/dprint/Prettier/ESLint-only/Prettier+ESLint/Ruff/Black/rustfmt/gofmt), never npx, `.cmd` shim avoided (node + bin script), timeout, stderr-exit-0, CRLF round trip, `FORMAT_FAILED` message, outside-project refused (RF 4). Use fake tool scripts in temp projects; a real Prettier test only if the repo's own Prettier is resolvable.
- [ ] Failing desktop tests: save formats then writes with the version, failure saves unformatted with a note, setting off skips, Ctrl+K S once, Shift+Alt+F without saving, older machine (no `files-format`) saves without formatting silently.
- [ ] Implement; full checks; PR.

### Task K: keys, quick open, panel width, file icons

**Files:** `lib/editor/vscode-keys.ts` (the spec's key list on `event.code`, macOS ⌘), `lib/editor/editor.ts` (install it; `Mod+/` inside an editor comments instead of opening help), `components/files/QuickOpen.svelte` (Ctrl+P from `files.suggest`, opens via `Workspace.openFromChat`), the side panel edge in `ChatView.svelte` (drag 240 px–50 %, keyboard, double-click reset, `settings.sidePanelWidth`), `lib/files/icons.ts` + `static/file-icons/` (Material Icon Theme subset, MIT notice in the licences file), used in FilesPanel tree, tab rows, Changed lists, QuickOpen; shortcuts help lists the editor keys.

**Interfaces:** consumes `Workspace.openFromChat` (Task G; until merged, call `Workspace.open` and note it).

- [ ] Failing tests: each key's command on a CodeMirror instance (comment toggles per language, move/copy/delete line, next occurrence, Ctrl+K S timing handled by Task F — don't duplicate), no app action fires for keys the editor handled, QuickOpen filter/open, panel resize bounds/persist, icon mapping (extensions, names, folders, fallback).
- [ ] Implement; screenshots of icons in two dark and two light looks; full checks; PR.

### Task C: Claude in Threadgarden

**Files:** service `packages/service/src/chat/tg-tools.ts` (SDK MCP server `threadgarden`: `suggest_open`, `suggest_diff`, `open_tabs` — paths checked with `files/project-path.ts`; `open_tabs` from the connections' `files.watch` sets), `sdk/real-adapter.ts` (add the server to `mcpServers`, `systemPrompt: {type:'preset', preset:'claude_code', append}`, auto-allow `mcp__threadgarden__*` in the permission path), Codex: same text as developer instructions, tools if the app-server supports per-session MCP (check; else note in PR); desktop: render the `mcp__threadgarden__suggest_*` tool calls as cards ("Open src/greet.ts:12" + reason) that call `Workspace.openFromChat` with the lines highlighted, path links in Claude's text/tool output (`path`, `path:line`, `path#Lx-y`, absolute inside the folder; not in the user's own code blocks; a missing file → note), Add to chat (Ctrl+Alt+K + right-click in file/diff tabs → a snippet badge `src/greet.ts:5-9` in that chat's composer, ≤ 200 lines, sent as a quoted block with the header), phone: cards/links open the file sheet, Add to chat from the sheet menu.

**Interfaces:** consumes `Workspace.openFromChat` (Task G; until merged, `Workspace.open`). Produces the composer `addSnippet({ path, from, to, text })`.

- [ ] Failing tests: tool handlers (RF 5 paths, open_tabs content never includes text), the adapter passes the server + append (fake SDK), auto-allow, cards render and open, link detection table (positive and negative cases), Add to chat badge content for a selection / cursor line / unsaved edits / diff old side, snippet send format.
- [ ] Implement; e2e with the mock (mock chat that "calls" suggest_open → card → click opens the file); full checks; PR.

### Task Z (lead): integration and release

- [ ] After all merge: full suites + e2e locally, docs (architecture "Editor groups", "Format on save", "Claude in Threadgarden"; README lines; release notes draft updated), independent whole-feature review, the owner's hand test on Windows, fixes, release 0.15.0.
