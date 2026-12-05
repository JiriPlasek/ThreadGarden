# Editor follow-ups from the owner's hand test (0.15.0)

Design, 2026-12-05. From the owner's first hand test of the 0.15.0 editor. Ships in 0.15.0, which stays held until these are in.

## Intent

The owner wants the editor to behave like VS Code in their hands. That means a Czech keyboard on Windows and several chats side by side. Three gaps showed up:

1. Opening Files (or Activity) in one split opens it in every split.
2. Commenting is not on Ctrl+´, the key VS Code uses for it on Czech Windows.
3. There is no go to definition.

## Goals

- **The side panel is per chat.** Each chat view has its own panel (Activity, Files or none), so one split can show Activity while another shows Files.
- **Keys match VS Code on Windows.** Editor shortcuts on punctuation keys sit where VS Code puts them on the user's layout. On Czech Windows, comment is Ctrl+´.
- **Go to definition.**
  - **F12** jumps to the definition of the word at the cursor.
  - **Ctrl+click** (⌘-click on Mac) jumps to the definition of the word under the mouse. The word is underlined while Ctrl is held over it.
  - **Alt+←** goes back to where you were.
  - Definitions are exact for TypeScript and JavaScript, and found by search for every other language.

## Non-goals

- Peek definition, find all references, rename symbol, hover info, Shift+F12 / Alt+F12.
- Language servers other than TypeScript's.
- Go to definition on the phone.
- A TypeScript bundled with Threadgarden. A project without its own `typescript` package uses search.

## Anti-goals

- F12 never runs code from a project git doesn't trust. It follows the same rule as format on save (#129).
- A slow or broken TypeScript project never freezes the editor or the service.
- Fixing Ctrl+´ must not break AltGr characters, or the Ctrl+1 and interface-size fixes.

## Approaches (F12)

- **A. Search the project.** git grep for definition patterns. Works for every language with no installs, but is sometimes wrong.
- **B. Real language servers.** TypeScript, rust-analyzer, pyright and so on. Exact, but heavy: per-project processes and per-language setup on every machine.
- **C. TypeScript language service for TS/JS, search for the rest.** **Chosen by the owner (2026-12-05).** It is exact where the owner mostly works, without B's weight.

## 1. A side panel per chat

- Today the panel is one global setting (`settings.activityOpen` / `filesOpen`) that every `ChatView` reads.
- Now each chat keeps its own choice, persisted next to its view mode (`chats.viewOf` / `setView` in `chats.svelte.ts`): `'activity' | 'files' | null`.
- A chat with no choice yet uses the panel chosen most recently anywhere. The global settings become "last chosen" and keep their stored keys, so nothing migrates. A user who never splits sees no change.
- Ctrl+Shift+E and the header buttons act on the chat they belong to. The keyboard shortcut acts on the focused chat.
- The panel width stays one shared setting.
- The narrow-window drawer (`overlay`) and Timeline keep their current per-view state.

## 2. Keys where VS Code puts them on Windows

- **VS Code's rule:** on Windows, VS Code matches shortcuts by the Windows virtual-key code. On macOS and Linux, it matches by physical key position. Threadgarden matched by position everywhere.
- **Change:** on Windows only, editor shortcuts on punctuation keys match `KeyboardEvent.keyCode`, which is the virtual-key code in WebView2: `/` = 191 (VK_OEM_2), `[` = 219, `]` = 221, and any other punctuation the editor binds.
  - On Czech Windows, VK_OEM_2 is the ´ key, so comment becomes Ctrl+´.
  - Letters and digits are unchanged.
  - macOS and Linux keep matching by position.
- **AltGr:** these bindings require `!altKey`, so AltGr (Ctrl+Alt) still types its characters.
- **Dead key:** ´ is a dead key. Ctrl+´ must comment the line without leaving a dead-key state that puts ´ on the next letter. This needs testing in WebView2. If keydown can't prevent it, the builder reports what happens.
- **The shortcuts help** shows the key as the user's layout labels it ("Ctrl+´" on Czech). Use `navigator.keyboard.getLayoutMap()` where it exists, and the US label otherwise.

## 3. Go to definition

- **Protocol (17, unreleased, so additive is fine):**
  - Method `files.definition`. Request: `{ sessionId, path, line, column, content? }`, where `content` is the unsaved text of the file.
  - Result: `{ targets: { path, line, column, preview }[], via: 'typescript' | 'search' }`.
  - Capability `files-definition`.
  - The Rust core refuses it, like the other `files.*` methods.
  - A machine without the capability: F12 says "Update Threadgarden on ‹machine› to go to definitions."
- **TypeScript (service):**
  - **When:** `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, with a `typescript` package found in the project's `node_modules`. The lookup has the same trust bounds as format on save: the git-trusted repo top with `safe.directory=` reset, the uid check, never above home.
  - **How:** load that package and build a `LanguageService` for the nearest `tsconfig.json` / `jsconfig.json`. Never load tsconfig `plugins`.
  - **Caching:** one service per config, kept for 10 minutes idle, at most 2 alive (least recently used goes).
  - **Time limit:** 5 s. On timeout, error or no result, fall back to search.
- **Search (service), for every other file, and for TS/JS without TypeScript:**
  - Take the identifier at the position.
  - Run `git grep -n -E` with definition patterns for the file's language family. That covers JS/TS/Svelte/Vue, Python, Rust, Go, Java/Kotlin/C#, C/C++, Ruby and PHP, plus a generic fallback.
  - Search only inside the chat's folder, tracked files only.
  - **Ranking:** the same file first, then files the current file imports, then by path distance. At most 20 results, time limit 3 s.
  - The builder may extend the pattern list.
- **App:**
  - **One target:** it opens in the same group, at the line and column (`openFromChat`), and the cursor goes there.
  - **Several targets:** a small picker lists `path:line` with the preview line, styled like quick open. Enter opens; Esc returns.
  - **None:** "No definition found for ‹word›."
  - After about 300 ms of waiting it shows "Finding definition…".
  - **Alt+←** returns to the previous file and position. It is a small back stack per chat, up to 20 entries. Alt+→ goes forward.
  - **Ctrl+click** goes to definition. Alt+click already adds cursors, VS Code style, so nothing moves there.
  - The help lists F12, Ctrl+click and Alt+←/→.

## 4. Path links that don't resolve

- Seen 2026-12-05: Claude named `libs/…/paymentDetails/` and then wrote `components/PaymentDetailsDialog.tsx:54-63`. The link resolved against the chat's folder, found nothing, and said "isn't in this chat's folder" (`files-context.ts:44`). That message is used for every miss, but it's only true for a path outside the folder.
- **Change:** when a link's path doesn't exist, the app looks it up by suffix in the project's file list (the one quick open uses: `git ls-files`, or the folder walk for a non-git folder). The suffix must match whole path parts.
  - **One match:** open it at the lines.
  - **Several:** a picker, the same one F12 uses.
  - **None:** "Can't find ‹path› in this chat's folder."
  - "Isn't in this chat's folder" stays only for paths that really point outside it.
- The same lookup serves suggest cards and snippets that point at a missing path.
- The Threadgarden system-prompt append (`tg-tools.ts`) says plainly: "always write the full path from the working folder, even right after naming a folder".

## Left to the builder

- Where the per-chat panel choice is stored, as long as it persists and follows a chat that moves to another machine.
- The exact search patterns and how imports are resolved for ranking.
- How the language service host reads files: from disk, with the unsaved `content` for the open file.

## Calls made after the builder check

A reviewer read this as the builder; these are the lead's calls on its questions.

- **The panel for a chat with no choice:** it takes a copy of the last-chosen panel the first time it is shown, and stores it as its own. It is never live: opening Files in split A never changes split B.
- **TypeScript targets outside the chat's folder** (hoisted `node_modules`, sibling packages, TypeScript's `lib.*.d.ts`): `files.*` stays confined to the chat's folder, and nothing reaches outside it. Such targets are dropped. If only those remain, F12 says "‹word› is defined outside this chat's folder (‹package or file name›)." Targets inside the folder, including `node_modules` there, open read-only like any file.
- **Follow solution-style tsconfigs:** follow `references` to the project that contains the file.
- **TypeScript 7 (native):** if the project's `typescript` package has no `createLanguageService`, use search. Native TypeScript is a follow-up.
- **The help label for Ctrl+´:** a table for known layouts (Czech: `´`; German: `#`; others as known), recognised from `getLayoutMap()`. Once the user presses the key, the label comes from the real `e.code` (remembered). Otherwise it shows the US label.
- **Search outside git** (not a repo, or a repo git refuses): walk the folder the way the file index does, with the same caps.
- **Back and forward on macOS:** follow VS Code: Ctrl+- and Ctrl+Shift+-. Alt+←/→ stays for Windows and Linux.
- **Smaller ones:**
  - the TypeScript service keeps warming up after a search fallback, so the next F12 is exact;
  - a single target opens through `openFromChat`;
  - Ctrl+. (Activity) acts on the focused chat like Ctrl+Shift+E;
  - Ctrl+- on Czech shrinks the interface, as in VS Code.
