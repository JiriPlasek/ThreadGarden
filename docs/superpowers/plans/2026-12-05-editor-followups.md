# Editor follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A side panel per chat, VS Code's Windows key rule (Ctrl+´ comments on Czech), go to definition (F12 / Ctrl+click / back), and path links that find files by suffix.

**Architecture:** Three independent branches.
- **P:** panel state moves from the global setting into each chat.
- **W:** the editor's punctuation bindings match `keyCode` on Windows.
- **D:** `files.resolve` (suffix lookup) plus a shared `FilePicker` land first, then `files.definition` on top. Service side: the TypeScript language service from the project, plus git-grep search. App side: F12, Ctrl+click, the back stack and the picker.

**Tech Stack:** Svelte 5, CodeMirror 6, Tauri 2, Node service, zod protocol, Rust core (refused list), the TypeScript compiler API.

**Spec:** `docs/superpowers/specs/2026-12-05-editor-followups-design.md`. Read it fully, including "Calls made after the builder check".

## Global Constraints

- Protocol stays 17 (unreleased). New methods are additive, each with a capability (`files-resolve`, `files-definition`). The Rust core's REFUSED list gets every new `files.*` method. Regenerate `methods.json` with `THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract` and keep only meaningful fixture diffs.
- `files.*` stays confined to the chat's folder (`resolveInProject`). Nothing reads outside it.
- Project code (TypeScript from `node_modules`) loads only under format on save's trust rules: `git -c safe.directory= rev-parse --show-toplevel`, the uid check, never above home. Reuse `format.ts`'s helpers; don't copy them.
- No Ctrl+Alt+character bindings off macOS. AltGr must still type.
- Copy: short plain sentences. Never run prettier on docs or README.

## Review Focus

1. Czech Windows: Ctrl+´ comments with no stray ´ on the next key. AltGr+Q still types `\`. Ctrl+- shrinks the interface outside the editor and inside it.
2. Two splits of two fresh chats: Files in one never opens in the other, and that survives a restart.
3. F12 in a pnpm monorepo, chat at the repo root: a symbol imported from a sibling package opens that package's source.
4. F12 on a project with a broken tsconfig, or 5,000 files: the editor never freezes, and it falls back to search in under 6 s.
5. A link `components/X.tsx:54-63` named relative to a subfolder opens the right file. Two files ending the same way open the picker.

---

### Task P: A side panel per chat (branch `fix/panel-per-chat`)

**Files:** `apps/desktop/src/lib/state/chats.svelte.ts` (next to `viewOf`/`setView`), `apps/desktop/src/lib/components/chat/ChatView.svelte:875-900`, `apps/desktop/src/lib/state/settings.svelte.ts` (activityOpen/filesOpen become "last chosen"), the toggle buttons, and the Ctrl+Shift+E / Ctrl+. handlers. Tests: `apps/desktop/tests/chat/` and an e2e in `groups.spec.ts`.

**Interfaces:**
- Produces `chats.panelOf(sessionId): 'activity' | 'files' | null` and `chats.setPanel(sessionId, panel)`. Both are persisted the same way the view mode is, and follow a chat that moves (retarget).
- The first `panelOf` for a chat with no stored value copies the last-chosen setting and stores it.

- [ ] Write failing tests:
  - two chats side by side; Files opened in A stays closed in B;
  - Activity in A with Files in B;
  - a fresh chat takes the last choice once, and is not linked live;
  - the choice survives a reload;
  - Ctrl+Shift+E toggles only the focused chat;
  - a moved chat keeps its panel.
- [ ] Implement, then run the desktop tests and the groups e2e. Commit, open the PR, get CI green.

### Task W: VS Code's Windows key rule (branch `fix/windows-vk-keys`)

**Files:** `apps/desktop/src/lib/editor/vscode-keys.ts`, `apps/desktop/src/lib/shortcuts.ts` (the `'/': ['Slash']` mapping and the labels), `KeyboardShortcutsDialog.svelte`, `apps/desktop/src/lib/interface-scale.ts` (check only). Tests: `apps/desktop/tests/editor/editor-keys.test.ts`, and the shortcuts help tests.

**Interfaces:**
- Produces `matchesVk(e: KeyboardEvent, key: '/' | '[' | ']' | …): boolean`. It returns `e.keyCode === VK[key] && !e.altKey` on Windows (`navigator.userAgent`/platform check that already exists in the code), and the existing `code` match elsewhere.
- Produces `keyLabel(key): string` for the help: the remembered real label, else the known-layout table via `getLayoutMap()`, else the US label.

- [ ] Write failing tests:
  - Windows plus a Czech event (`key:'Dead'` or `'´'`, `code:'Equal'`, `keyCode:191`, ctrl) comments the line;
  - the US Windows event (`code:'Slash'`, `keyCode:191`) comments;
  - Czech `code:'Slash'` (types `-`, `keyCode:189`) does not comment and is left to the interface size;
  - Ctrl+Alt plus any of these does nothing, so AltGr still types;
  - on macOS and Linux, the old `code` behaviour stays;
  - the help shows "Ctrl+´" with a Czech layout map, and the US label without one.
- [ ] Dead key: after the comment keydown, a following plain keypress types its own character with no ´. Test what jsdom allows, and put an e2e on chromium if it can simulate it. Otherwise list it in the PR as an owner hand-test.
- [ ] Implement, then commit, open the PR, get CI green.

### Task D1: Find a linked file by suffix (branch `feat/definition`, first PR)

**Files:** `packages/protocol/src/files.ts` and `methods.ts` (`files.resolve`: `{ sessionId, path }` → `{ matches: string[] }`, capped at 20, capability `files-resolve`), `packages/service/src/files/file-index.ts` (reuse its list; non-git walk), `server/handlers/files.ts`, `core/src/methods.rs`, `apps/desktop/src/lib/components/chat/files-context.ts` (`missingNote`), a new `apps/desktop/src/lib/components/files/FilePicker.svelte`, and `packages/service/src/chat/tg-tools.ts` (the prompt sentence from the spec).

**Interfaces:**
- Produces `FilePicker` with props `{ items: { path: string; line?: number; preview?: string }[]; onPick(item); onCancel() }`, styled like QuickOpen. D2 reuses it.
- Suffix matching uses whole path parts: `components/X.tsx` matches `a/b/components/X.tsx`, never `a/bcomponents/X.tsx`.

- [ ] Write failing tests:
  - service: one match, several, none, part-boundary, non-git folder, outside-folder input refused;
  - app: a link resolving to one file opens it at the lines; several open the picker; none says "Can't find ‹path› in this chat's folder."; a real outside path still says "isn't in this chat's folder";
  - a machine without the capability keeps the old behaviour.
- [ ] Implement, then commit, open the PR, get CI green.

### Task D2: Go to definition (same branch, after D1, second PR)

**Files:**
- Protocol: `files.definition`, as in the spec, with capability `files-definition`.
- Service: new `packages/service/src/files/definition.ts` (TS language service: load the project's `typescript` through format's trust helpers; nearest tsconfig/jsconfig, following solution `references`; no plugins; LRU of 2, 10 min idle; 5 s budget; keep warming after the fallback) and `packages/service/src/files/search-definition.ts` (git grep patterns per language family, ranking, 3 s, the non-git walk). Plus the handler.
- App: `apps/desktop/src/lib/editor/definition.ts` (F12, Ctrl/⌘-click with the underline while the modifier is held, the back and forward stack per chat: Alt+←/→, and Ctrl+- / Ctrl+Shift+- on macOS), wired in `FileTab.svelte`. The help entries go in `shortcuts.ts`.

**Interfaces:**
- Consumes `FilePicker` (D1).
- Produces `findDefinition(root, path, line, column, content?) → { targets, via }` in the service.

- [ ] Write failing tests:
  - service TS: a local function; an import from another file; a monorepo sibling package inside the chat's folder; a target outside the folder dropped, with the "defined outside" result; a broken tsconfig falls back to search; a project without `typescript` uses search; an untrusted repo (`GIT_TEST_ASSUME_DIFFERENT_OWNER`) never loads its TypeScript; a timeout falls back;
  - service search: Python `def`, Rust `fn`, Go `func`, Svelte/JS `function`/`const`, the ranking, the cap;
  - app: F12 with one target opens at the line and column; several open the picker; none shows the note; "Finding definition…" after 300 ms; Ctrl+click jumps; Alt+click still adds a cursor; back and forward return to the position; F12 on an old machine shows the update note.
- [ ] e2e on the mock: F12 on a symbol opens its file at the line, and Alt+← goes back.
- [ ] Docs: architecture "Go to definition", plus a line in the README feature list. Then commit, open the PR, get CI green.
