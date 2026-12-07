# File actions in the Files tree

Design, 2026-12-06. Asked by the owner on 2026-12-06: "we need to be able to right click file and have normal options like rename delete etc, also create files and folders". Ships in 0.15.2, released right after.

## Intent

The Files panel (0.15.0) can browse, open and edit, but not manage files. The owner expects VS Code's Explorer: right-click a file or folder for the usual actions, and create files and folders.

## Goals

- A right-click menu in the Files tree, on files, folders and the empty space below them.
- Rename, delete, new file and new folder, all inside the chat's folder.
- Delete moves to the system's bin where the machine has one (owner's choice A).
- Open tabs follow renames and deletes.
- The same menu on the phone, on a long press.

## Non-goals

- Drag and drop to move files in the tree; cut, copy and paste; duplicate.
- Picking several files at once.
- Undo for rename. A deleted file comes back from the bin, through the system's own tools.
- Actions in the Changed lists (they keep their current menu-less rows).

## Anti-goals

- Nothing outside the chat's folder is ever renamed, deleted or created, and the chat's folder itself can't be renamed or deleted.
- A rename never overwrites an existing file or folder.
- Delete never skips its confirm.
- Unsaved edits are never lost silently: not when a file is renamed, and not when it's deleted.

## Approaches (Delete)

- **A. Move it to the bin (chosen by the owner, 2026-12-06).** Windows Recycle Bin, macOS Trash, the Linux desktop trash. After a confirm. A machine with no bin deletes for good, and the confirm says so.
- **B. Delete for good after a confirm.** Simpler, but a mistake comes back only through git, and only for tracked files.

The rest has one sensible shape: VS Code's Explorer menu on top of three new service methods.

## Protocol (stays 17)

New methods under one new capability, `files-manage`, added without a protocol bump, as `mcp.add` / `mcp.remove` were under `mcp-config` (architecture.md, Protocol 12):

- `files.rename { sessionId, from, to }` → `{}`. `from` and `to` are paths relative to the chat's folder, and `to` may name another folder inside it. The error `EXISTS` is returned when `to` is taken. Renaming a file only to change the case of its name works on Windows and macOS.
- `files.delete { sessionId, path }` → `{ trashed: boolean }`. Works for a file or a folder (with its contents).
- `files.mkdir { sessionId, path }` → `{}`. Creates missing parent folders too. The error `EXISTS` is returned when anything is at `path`.
- **New file** uses the existing `files.write` with `version: null` (it already refuses when the file exists), then opens it.
- **A preview for the confirm:** `files.delete` takes an optional `dryRun: true`, which answers `{ trashed: boolean }` without deleting, so the confirm can say whether the item goes to the bin.

**The rest:**
- The Rust core refuses all three methods (REFUSED list, and `methods.json` regenerated).
- A machine without `files-manage` shows only Open, Open to the side, Copy path, Copy relative path and Reveal. Each edit item is disabled with the reason "Update Threadgarden on ‹machine› to rename and delete files."

## Service

- **Confinement:** every path goes through `resolveInProject`, and `files.rename` checks both ends. A path equal to the chat's folder is refused (`OUTSIDE_PROJECT`). A symlink is renamed or deleted as the link itself, never its target.
- **The bin:**
  - **Windows:** PowerShell's `Microsoft.VisualBasic.FileIO.FileSystem` `DeleteFile` / `DeleteDirectory` with `SendToRecycleBin`. Run it with the full path to `powershell.exe` and `-NoProfile`, and pass the path as an argument, never inside the script text.
  - **macOS:** move the item into `~/.Trash`, adding a number to the name when it's taken. Don't use Finder: it asks for an automation permission.
  - **Linux:** the freedesktop trash (`$XDG_DATA_HOME/Trash`, by default `~/.local/share/Trash`) with its `info/*.trashinfo` file. It's used only when that folder already exists, meaning a desktop made it, and the item is on the same filesystem as it. Otherwise the delete is permanent, so a headless server never fills a bin no one empties.
  - **When the bin fails:** the result is an error (`TRASH_FAILED`, with the reason), never a silent permanent delete.
- **Watching:** after an action, the tree, the Changed lists and open tabs update through the existing `files.watch` / `files.changed` path. A `files.changed` for the old and the new path is enough; the app also refreshes the tree right away.
- **The file index** (quick open, links found by their ending) forgets its list for the folder after any action, the way it does for a `Write` seen live.

## App

- **The menu** (the existing `ui/context-menu`):
  - **On a file:** Open, Open to the side, New file…, New folder… (both in the file's folder), Rename… (F2), Delete (Del), Copy path, Copy relative path, Reveal in Explorer (Finder on macOS, File manager on Linux; This PC only, as "Open in editor" is today).
  - **On a folder:** New file…, New folder…, Rename…, Delete, Copy path, Copy relative path, Reveal.
  - **On the empty space:** New file… and New folder… at the top level.
- **Header buttons:** two small icon buttons in the panel's header, "New file" and "New folder". They create in the selected folder, or at the top level.
- **Keyboard:** the menu opens with Shift+F10 and the context-menu key too. F2 renames and Del deletes the focused tree row.
- **Rename and create in place:** a text field replaces the row's name, or a new row appears in its folder. Enter commits and Esc cancels; clicking away commits, as in VS Code. Rename selects the name without its extension.
  - The field refuses an empty name and the names `.` and `..`. A `/` in a new name creates folders on the way (`a/b.ts`).
  - The service's error shows under the field. "A file or folder named ‹x› already exists." for `EXISTS`; the field stays open.
- **Delete confirm:** "Move ‹name› to the Recycle Bin?" (Trash on macOS and Linux). For a folder it also says "and everything in it". When `dryRun` answers `trashed: false`, it reads "Delete ‹name› for good? This machine has no bin." Buttons: Delete and Cancel.
- **Open tabs:**
  - A rename moves every tab of the file, or of a file inside a renamed folder, to the new path. Unsaved edits, the cursor and the scroll position go with it.
  - A delete closes those tabs. If any has unsaved edits, the confirm lists them first ("‹file› has unsaved edits. They will be lost.").
  - Diff tabs of those paths close.
  - The per-chat state persisted across restarts updates too.
- **Phone:** a long press on a row opens the same items as a bottom sheet. There is no Reveal on the phone. Rename and create use the same in-place field.
- **Claude's view:** `open_tabs` reports the new paths after a rename. Nothing else changes for the agent.

## Left to the builder

- The exact component split, for example a `FileTreeMenu.svelte`, plus a small `file-actions.ts` holding the tab retargeting.
- How the Windows bin call reports errors.
- The icons for the menu and the header buttons, from lucide like the rest.
- Tests: service tests with real temp folders, covering rename (file, folder, into a subfolder, case only, onto an existing name), delete (file, folder, bin and permanent, symlink, the root refused, outside refused) and mkdir. Also the handler, the capability, the Rust refusal, the app menu and its keys, in-place rename and create, the confirm wording, tabs following a rename and closing on delete, and the old-machine note. Plus an e2e on the mock: create a file, rename it, delete it.

## Calls made after the builder check

A reviewer read this as the builder; these are the lead's calls on its questions.

- **WSL machines** (`linux` with `host: 'wsl'`): a project on a Windows drive (`/mnt/<letter>/…`) goes to the Windows Recycle Bin. The service calls `powershell.exe` from inside WSL with the path converted by `wslpath -w`. Everywhere else WSL follows the Linux rule. The confirm's wording follows where the item actually goes.
- **A drive with no bin counts as "no bin"**: the dry run answers `trashed: false`, and the confirm says the delete is permanent. It doesn't fail. This covers:
  - Windows: a network share (UNC, or a mapped network drive);
  - an item larger than the Recycle Bin can hold on that drive, where the service can check it (otherwise note it in the PR);
  - macOS: another volume without a usable `.Trashes/<uid>`. Use that folder when it exists.
  A hidden service must never let Windows show a dialog or delete silently. `TRASH_FAILED` stays for a bin that exists but refuses.
- **Which tabs follow:** this chat's tabs on this device. Other chats, and other devices, get the `files.changed` of today: a deleted file shows the "deleted" bar with its edits kept. No new event.
