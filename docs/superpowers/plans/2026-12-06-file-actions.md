# File actions in the Files tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Right-click (and long-press on the phone) the Files tree to create, rename and delete files and folders, with Delete going to the system's bin.

**Architecture:** Three new `files.*` methods under the capability `files-manage` (protocol stays 17). The service does each action inside the chat's folder (`resolveInProject`). A new `trash.ts` holds the per-platform bin logic. The app gets a `FileTreeMenu` on the existing `ui/context-menu`, in-place name fields in the tree, and `file-actions.ts` to move or close this chat's tabs.

**Tech Stack:** zod protocol, Node service, Rust core (refused list), Svelte 5, CodeMirror tabs, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-06-file-actions-design.md`. Read it fully, including "Calls made after the builder check".

## Global Constraints

- Protocol stays 17. `files.rename`, `files.delete` and `files.mkdir` are additive under the capability `files-manage`, like `mcp-config`. Add them to the Rust core's REFUSED list and regenerate `methods.json` with `THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract`.
- Nothing outside the chat's folder is touched, and the folder itself can't be renamed or deleted (`OUTSIDE_PROJECT`).
- A rename never overwrites (`EXISTS`). A bin that refuses gives `TRASH_FAILED`, never a silent permanent delete.
- Windows: `powershell.exe` by full path, `-NoProfile`, the path passed as an argument, never in the script text. A hidden service never shows a Windows dialog.
- A machine without `files-manage` disables the edit items with the reason "Update Threadgarden on ‹machine› to rename and delete files."
- Copy is exact as in the spec: "Move ‹name› to the Recycle Bin?" (Trash on macOS and Linux), "and everything in it", "Delete ‹name› for good? This machine has no bin.", "A file or folder named ‹x› already exists.", "‹file› has unsaved edits. They will be lost."
- Never run prettier on docs or README. Don't change `.github/workflows`.

## Review Focus

1. Renaming an open file that has unsaved edits: the tab follows to the new path with its edits, and Ctrl+S then saves to the new path, never the old one.
2. Deleting a folder that holds an open file with unsaved edits: the confirm names that file before anything is deleted.
3. A rename typed while the Files filter is on, or while the tree refreshes from a `files.changed`: the name field doesn't vanish mid-typing.
4. Case-only rename (`readme.md` → `README.md`) on Windows and macOS: it works and the tab follows.
5. A symlink to a folder outside the chat's folder: Delete removes only the link, and the target is untouched.

---

### Task 1: Protocol and service

**Files:**
- Modify: `packages/protocol/src/files.ts`, `packages/protocol/src/methods.ts` (the three methods, `EXISTS` and `TRASH_FAILED` if missing, the capability `files-manage`), `packages/service/src/server/handlers/files.ts`, the service's capability list, `apps/desktop/src-tauri/core/src/methods.rs`, the `methods.json` fixture, `docs/architecture.md` (a short "File actions" paragraph plus the capability in the list at "What a machine can do").
- Create: `packages/service/src/files/manage.ts` (`renamePath`, `deletePath`, `makeFolder`) and `packages/service/src/files/trash.ts`.
- Test: `packages/service/test/files/manage.test.ts`, `packages/service/test/files/trash.test.ts`, the handler and protocol tests, and the Rust contract test.

**Interfaces:**
- Produces (protocol):
  - `files.rename { sessionId, from, to } → {}`
  - `files.delete { sessionId, path, dryRun?: boolean } → { trashed: boolean }`
  - `files.mkdir { sessionId, path } → {}`
- Produces (service):
  - `renamePath(cwd: string, from: string, to: string): Promise<void>`
  - `deletePath(cwd: string, rel: string, opts: { dryRun?: boolean; host?: 'wsl' }): Promise<{ trashed: boolean }>`
  - `makeFolder(cwd: string, rel: string): Promise<void>`
  - In `trash.ts`: `binFor(absPath: string, env): Promise<Bin | null>` and `moveToBin(absPath: string, bin: Bin): Promise<void>`, where `Bin` describes the platform's bin (Windows, macOS `~/.Trash` or a volume's `.Trashes/<uid>`, freedesktop with its folder, WSL through `powershell.exe`).
- After each action: emit `files.changed` for the paths involved, and drop the file index's list for the folder.

- [ ] **Step 1: Write `manage.test.ts`** with real temp folders. Cases:
  - rename a file, a folder, into a subfolder, and case only (skip where the filesystem can't);
  - rename onto an existing name gives `EXISTS`, and both files stay;
  - rename or delete of `''`/`.` (the root) and of `../x` gives `OUTSIDE_PROJECT`;
  - mkdir with parents; mkdir onto anything existing gives `EXISTS`;
  - delete of a file and of a folder with contents, with the bin stubbed to "none" (gone for good, `trashed: false`) and to a temp bin (moved there, `trashed: true`);
  - `dryRun` deletes nothing and answers the same `trashed`;
  - a symlink to an outside folder: delete removes the link, and the target and its files remain;
  - a `files.changed` is emitted for the old and new paths.
- [ ] **Step 2: Write `trash.test.ts`.** It covers:
  - freedesktop: no `Trash` folder means `null`. With one, the item moves to `files/` and an `info/<name>.trashinfo` holding `Path=` (percent-encoded) and `DeletionDate=` is written. A taken name gets a number. Another filesystem means `null` (stub `stat().dev`).
  - macOS: moves into the given `~/.Trash`, numbering a taken name. Another volume without `.Trashes/<uid>` means `null`.
  - Windows and WSL: the PowerShell command line built for a path with spaces, quotes and `$`. Assert that the path is an argument, not script text, and that the exe path is absolute. A UNC path means `null`. WSL converts `/mnt/c/…` with `wslpath -w` (stubbed), and a non-`/mnt` path follows the Linux rule.
  - A bin that fails gives `TRASH_FAILED` with the reason.
- [ ] **Step 3: Run them** (`corepack pnpm --filter @threadgarden/service exec vitest run test/files/manage.test.ts test/files/trash.test.ts`); expect failure.
- [ ] **Step 4: Implement `trash.ts`, `manage.ts`, the protocol, the handler and the capability.** Run the tests; pass.
- [ ] **Step 5: Rust:** add the three to REFUSED, regenerate `methods.json`, then `cargo test`, `clippy` and `fmt`.
- [ ] **Step 6: Run the protocol and service suites whole, plus typecheck and lint.** Commit `feat(files): rename, delete to the bin, and new folders (files-manage)`.

### Task 2: The desktop menu and in-place names

**Files:**
- Create: `apps/desktop/src/lib/components/files/FileTreeMenu.svelte` and `apps/desktop/src/lib/components/files/file-actions.ts`.
- Modify: `apps/desktop/src/lib/components/files/FilesPanel.svelte` (the tree rows, the header buttons, F2/Del/Shift+F10), the workspace/tab state that holds this chat's file and diff tabs (`retargetTabs`, `closeTabsUnder`), and the files client calls.
- Test: `apps/desktop/tests/files/file-actions.test.ts` (new), `apps/desktop/tests/files/tree-menu.test.ts` (new), `apps/desktop/e2e/files.spec.ts`, and the mock service in e2e so it serves the three methods.

**Interfaces:**
- Consumes: Task 1's methods and the capability `files-manage`.
- Produces:
  - `retargetTabs(ws: Workspace, from: string, to: string): void`: moves every file and diff tab at `from`, or under `from/`, to the same place under `to`, keeping the unsaved text, cursor and scroll. Persisted.
  - `tabsUnder(ws: Workspace, path: string): { path: string; dirty: boolean }[]`
  - `closeTabsUnder(ws: Workspace, path: string): void`

- [ ] **Step 1: Write `file-actions.test.ts`.** It checks:
  - retarget moves a dirty file tab and keeps its text; a folder rename moves `a/x.ts` and `a/b/y.ts`; a diff tab moves too;
  - after a retarget, Save writes to the new path;
  - `tabsUnder` lists dirty tabs in a folder;
  - close removes them.
- [ ] **Step 2: Write `tree-menu.test.ts`.** It checks:
  - right-click on a file shows the file items in the spec's order;
  - on a folder, the folder items; on empty space, New file… and New folder…;
  - Shift+F10 and the context-menu key open the menu;
  - F2 opens the name field with the name selected minus its extension; Enter commits (`files.rename` called), Esc cancels, a blur commits;
  - an empty name, `.` or `..` is refused;
  - `EXISTS` shows "A file or folder named ‹x› already exists." and keeps the field open;
  - New file… shows a new row in the folder; Enter calls `files.write` with `version: null` and opens the file; `a/b.ts` creates the folder on the way;
  - Del opens the confirm with the bin wording from the `dryRun`, the folder wording, the no-bin wording, and the unsaved-edits line naming the dirty file;
  - Delete closes the tabs; Cancel changes nothing;
  - a machine without `files-manage` shows the edit items disabled, with the update reason;
  - the name field survives a tree refresh and an active filter (Review Focus 3);
  - Reveal shows only on This PC.
- [ ] **Step 3: Run them; expect failure.**
- [ ] **Step 4: Implement.**
  - Lucide icons: FilePlus, FolderPlus, Pencil, Trash2, Copy, FolderOpen.
  - Reveal reuses the existing This PC opener that "Open in editor" uses, in reveal mode.
- [ ] **Step 5: Run `tests/files` and the whole desktop suite; pass.** Then typecheck and lint.
- [ ] **Step 6: e2e in `files.spec.ts`:** create `notes/todo.md` from the header button, rename it to `done.md` with an open tab following, then delete it, with the tab closing. Run the chromium project.
- [ ] **Step 7: Screenshots** of the menu and the confirm, dark and light; look at them. Commit `feat(desktop): file actions in the Files tree`.

### Task 3: The phone

**Files:**
- Modify: the phone's files sheet (find the component that renders the tree on the phone, likely in `components/phone/`), and reuse `FileTreeMenu` items as a bottom sheet.
- Test: `apps/desktop/tests/phone/` (the files sheet test), `apps/desktop/e2e/phone.spec.ts`. Docs: one line in `docs/phone.md`.

**Interfaces:**
- Consumes: `FileTreeMenu`'s items, `retargetTabs` and `closeTabsUnder` from Task 2.

- [ ] **Step 1: Write the tests.** They check:
  - a long press (500 ms) on a row opens a sheet with the file items, without Reveal;
  - Rename uses the in-place field;
  - Delete shows the confirm;
  - Android Back closes the sheet first.
- [ ] **Step 2: Run them; expect failure.** Implement. Run `tests/phone`; pass.
- [ ] **Step 3: e2e in `phone.spec.ts`:** long-press a file, then rename it. Screenshot it at 360 px and look at the picture. Commit `feat(phone): file actions on a long press`.

### Done

Run protocol, service and desktop `test`, `typecheck` and `lint`, then the full e2e. Run the Rust tests. Then a PR to `main`, with green CI.
