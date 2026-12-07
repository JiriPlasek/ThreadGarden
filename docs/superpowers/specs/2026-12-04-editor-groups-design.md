# Editor groups, IDE comforts, and Claude in Threadgarden — design

Date: 2026-12-04. Status: approved in conversation, goes into 0.15.0 (held for it).
Builds on: `2026-12-04-files-in-chat-design.md` (#114–#121, merged, unreleased).

## Why

Files in a chat made Threadgarden a place to read and touch code beside the
agent. The owner wants it to feel like an editor they already know: VS Code's
keys and format on save, splits that work like VS Code / Neovim (drag a tab to
an edge, each side with its own tabs), a resizable side panel, file icons. And
the chats should know they run in Threadgarden: point the user at files, and
take exact lines from the editor. Not a full IDE: no language servers,
debugging, terminals or extensions.

Anti-goals: anything that writes to a file without the user seeing it; Claude
seeing editor context the user didn't send; a second split model living beside
the old one.

## Decisions (the owner's)

1. Hold 0.15.0 and build all of this into it (one protocol bump: 17).
2. Splits are **editor groups** at both tab levels, replacing Ctrl+click
   picking and the Side by side button. Drop zones on all four edges and the
   middle; nested splits (columns and rows); both levels split at once.
   Ctrl+\ splits right.
3. Tabs don't cross levels: top-level groups hold chats; a chat's inner
   groups hold its Chat, file and diff tabs.
4. Format on save runs the project's formatter, then `eslint --fix` if the
   project has ESLint. On by default, a setting turns it off, Ctrl+K S saves
   once without formatting.
5. Claude **suggests** files (a button in the chat, links on paths); nothing
   opens by itself.
6. Claude sees editor context **only when the user sends it** (Add to chat,
   or an @ mention). No automatic selection sharing.

## Approaches considered

- **Splits:** one layout model (a tree of splits whose leaves are groups) and
  one group view, shared by both levels with different tab kinds — chosen.
  Separate implementations per level would double the code and drift apart.
  Dragging uses pointer events (like #107's tab reorder), not HTML5 drag and
  drop, which is unreliable in WebView2/WebKitGTK and collides with Tauri's
  file-drop handling.
- **Format:** a `files.format` method that returns formatted text without
  writing — chosen; the editor shows it, then saves through `files.write` with
  its version check, and Shift+Alt+F formats without saving. Formatting inside
  `files.write` saves a round trip but couples the two and can't format alone.
- **Claude in Threadgarden:** an in-process MCP server the service adds to each
  Claude chat through the Agent SDK (`mcpServers` with an SDK server), plus an
  `append` to the `claude_code` system-prompt preset (`sdk/real-adapter.ts`) —
  chosen. Speaking Claude Code's VS Code IDE protocol instead would add
  automatic selection sharing the owner declined, and depends on an
  undocumented protocol.

## 1. Editor groups

**Model** (`state/layout.svelte.ts`, new, generic over the tab kind):

```ts
type Layout<T> = Group<T> | Split<T>;
type Group<T> = { kind: 'group'; id: string; tabs: T[]; active: string };
type Split<T> = { kind: 'split'; id: string; dir: 'row' | 'column'; children: Layout<T>[]; sizes: number[] };
```

One focused group per level. Operations: open tab (into the focused group;
focuses an existing tab wherever it is), close tab (a group losing its last tab
closes; a split left with one child collapses into it), move tab (to a group,
at an index), split (a group's edge + a tab → a new group beside it, same-
direction neighbours join the parent split instead of nesting), resize,
equalise, focus group n. Limits: at most 4 groups per level; min group width
280 px, min height 160 px (below that a level shows only its focused group,
others stay mounted and hidden, as #116 does).

**Top level** (`tabs.svelte.ts`): the chat tabs become `Layout<ChatTab>`;
Analytics is a tab that can't leave the first group (or: can't be split
into a new group — builder's call, keep it simple). The `+`, Ctrl+N and opening
a chat from the list go to the focused group. Window title follows the
focused group's active chat. Saved under `uiState` `tabs`; the #116 split
(`keys/sizes/focused`) migrates to a row of groups (the focused key's group
also takes every open tab that wasn't in the split).

**Inside a chat** (`workspaces.svelte.ts`): `Layout<WorkspaceTab>`; the Chat
tab is a normal tab that can sit in any group but can't be closed and exists
once. The Files/Activity panel stays at the right of the whole chat. Opening a
file goes to the focused group; Claude's suggested files too. The #119 split
(`tabs/sizes/focused`) migrates the same way. The chat (ChatView's content) is
still made once and its element moved into whichever group shows it (#119).

**Drag** (`components/layout/GroupView.svelte`, `DropZones`): press on a tab
and move past 4 px → a drag ghost; over any group of the same level, five
zones (edges 25 %, middle) highlight with a preview of the result; over a tab
row, an insertion mark (reorder or move into that group). Esc cancels. Drop
outside any group: cancel. Keyboard: Ctrl+\ split right with the active tab,
Ctrl+K ←/→/↑/↓ move the active tab to the neighbouring group (VS Code's
"move editor into next group"), Ctrl+1…4 focus group n. The tab right-click
menu gains Split right / Split down / Move to group…. Touch/phone: no groups
(one tab at a time, as today).

**Keys that follow focus:** Ctrl+W, Ctrl+Tab, Ctrl+S act on the focused
group's active tab (the existing rules, per group). Esc never stops a turn
from a file pane or during a drag.

## 2. IDE comforts

**VS Code key layer** (`lib/editor/vscode-keys.ts`), matched on physical keys
(`event.code`, as VS Code does — Ctrl+/ on US, shown as Ctrl+´ etc. on other
layouts): toggle line comment (Ctrl+/), block comment (Shift+Alt+A), move line
(Alt+↑/↓), copy line (Shift+Alt+↑/↓), delete line (Ctrl+Shift+K), insert line
below/above (Ctrl+Enter / Ctrl+Shift+Enter), add next occurrence (Ctrl+D),
select all occurrences (Ctrl+Shift+L), add cursor (Alt+click, Ctrl+Alt+↑/↓),
indent/outdent (Ctrl+] / Ctrl+[), find / replace (Ctrl+F / Ctrl+H), go to line
(Ctrl+G), fold / unfold (Ctrl+Shift+[ / ]), format document (Shift+Alt+F),
save without formatting (Ctrl+K S), quick open (Ctrl+P: a file of the chat's
project, from `files.suggest`, opens in the focused group). macOS uses ⌘ where
VS Code does. Listed in the shortcuts help. Checked against `shortcuts.ts` so
a key handled by the editor doesn't also run an app action (today Mod+/ opens
the shortcuts help: inside a focused editor it comments instead).

**Format on save** (service `files/format.ts`, method `files.format`): input
`{sessionId, path, content, eol}`, output `{content: string | null, tools:
string[]}` (`null`: no formatter applies; `tools`: what ran, e.g.
`["prettier", "eslint"]`). Detection, from the file's folder up to the chat's
folder:
- JS/TS/JSON/CSS/HTML/Markdown/YAML/Svelte/Vue: Biome (`biome.json(c)`), else
  dprint (`dprint.json`), else Prettier (any Prettier config or a `prettier`
  key in `package.json`) — then ESLint `--fix` (stdin, dry-run output) when an
  ESLint config exists and the file type is one ESLint handles.
- Python: Ruff (`ruff.toml`, `[tool.ruff]`) else Black (`[tool.black]`).
- Rust: rustfmt (edition from the nearest `Cargo.toml`). Go: gofmt.
Only the project's installed copy (`node_modules` up to the git work tree's
top as `git -c safe.directory= rev-parse --show-toplevel` says, else the chat's folder; only
folders the user owns, never a disk root or above home; Python's
`.venv`; rustfmt/gofmt from PATH by full path, rustup told not to install a
toolchain) — never a download (`npx`), except that dprint fetches the
plugins its config lists the first time. A later tool failing (ESLint after
Prettier) keeps the earlier text and says why (`note`).
Node tools run through node with the package's bin script, not a `.cmd` shim.
Content through stdin; 10 s limit; two formats at once per machine, the rest
queued (skipped after 20 s, or when a newer save of the file comes); output up to `FILE_TEXT_MAX`; line endings
kept. A failure is `FORMAT_FAILED` with the tool's first error line. The
client: Save → format → put the result in the editor (one undo step) → save;
a format failure saves unformatted and shows the reason quietly. Running the
project's formatter runs project code on that machine; the chat's agent can
already do that, so this adds no reach. Setting `formatOnSave` (default on).

**Resizable panel:** the Files/Activity panel's left edge drags (240 px to
half the window), keyboard-resizable, double-click resets; saved in settings.

**File icons:** a bundled subset of Material Icon Theme (MIT, attribution in
the licences file) by extension and well-known names (`package.json`,
`Dockerfile`, `.gitignore`…), folder open/closed; in the tree, tabs, Changed
lists and Ctrl+P. Generic icon for the rest; colours readable on every look.

## 3. Claude in Threadgarden

**Awareness:** chats Threadgarden starts get an `append` to the system prompt:
it runs in Threadgarden; the user sees the chat's files in tabs beside it; use
the `threadgarden` tools to point at files; paths written as
`path:line` become links. Codex chats get the same text as developer
instructions; the tool server too if the Codex app-server takes MCP servers
per session (builder checks; otherwise links only).

**Tools** (in-process MCP server `threadgarden`, service `chat/tg-tools.ts`):
- `suggest_open(path, line?, endLine?, reason?)`: shows a card in the chat
  — "Open src/greet.ts:12" with the reason — the user clicks to open it (in
  the focused group, scrolled and the lines highlighted). Nothing opens on its
  own.
- `suggest_diff(path, source?)`: the same for a diff tab.
- `open_tabs()`: which of this chat's files are open in Threadgarden (paths
  only; never their unsaved content or selection).
Paths are checked like `files.*` (inside the chat's folder). Allowed without a
permission prompt (they don't touch anything). Cards are transcript items so
they survive a reload; on the phone they open the file sheet.

**Links:** in Claude's text and tool output, a path to a file inside the
chat's folder (`src/greet.ts`, `src/greet.ts:12`, `src/greet.ts#L5-9`,
absolute paths inside the folder) is a link that opens it the same way. Not in
code blocks the user wrote.

**Editor → chat:** "Add to chat" (Ctrl+Alt+K, right-click in a file or diff
tab): puts a reference badge for the selection — `@src/greet.ts#L5-9`, or the
line under the cursor when nothing is selected — into that chat's composer,
reusing the @ mention badges; the message sends it as the file reference
Claude Code understands. Focus moves to the composer.

## Protocol 17 additions (unreleased, so no bump)

- `files.format` and `FORMAT_FAILED`; capability `files-format` (with `files`).
- The suggestion card: a transcript item kind for `suggest_open` /
  `suggest_diff` results, or a rendering of the tool call's input — builder's
  call; prefer rendering the tool call (no new item kind).
- No method for links or Add to chat (UI only).

## Phone

Groups: none (one tab at a time). Format on save: yes. Keys: n/a. Panel: a
sheet already. Suggestion cards and links: open the file sheet. Add to chat:
from the file sheet's menu.

## Calls made after the builder check (the lead's; the owner may overrule)

- **A tab exists once per level and moves, never copies.** One editor view
  per file (no two views of one `FileDoc`). Ctrl+\ moves the active tab into a
  new group on the right; on a group's only tab it does nothing (VS Code would
  duplicate). Dragging a group's only tab onto its own edge does nothing.
- **Where a file opened from the chat goes** (a suggestion card, a path link,
  the Files panel, Ctrl+P while the chat is focused): the most recently
  focused group that isn't the chat's own; if there is none, a new tab in the
  chat's group (it becomes active, the chat stays one tab away). The layout
  keeps a "last editor group" for this.
- **Group keys act on the inner level** (the focused chat's groups): Ctrl+\,
  Ctrl+Alt+←/→ (move the active tab to the previous/next group, VS Code's own
  binding — no Ctrl+K arrow chords), Ctrl+1…4. Top-level chat groups are
  split by dragging or the tab's right-click menu (Split right / Split down /
  Move to group).
- **Ctrl+K stays the quick switcher.** Only inside a focused editor, Ctrl+K
  waits up to 1 s for S (save without formatting); any other key or the
  timeout opens the quick switcher as before.
- **Add to chat sends what the user sees:** the selected text (or the line
  under the cursor) as a quoted snippet headed by its path and lines
  (`src/greet.ts:5-9`), shown as a badge in the composer, up to 200 lines. It
  matches unsaved edits and either side of a diff, and works for Codex chats.
- **ESLint-only projects:** `eslint --fix` runs on save even when no formatter
  is found (decision 4: whenever the project has ESLint).

## Left to the builder

Exact drag visuals (match the app), the Material subset's size, how ESLint is
invoked per version (flat config vs legacy), the migration details, whether
Analytics may share a group. Machine names in tests: `wobble`, `wobbletron`.
