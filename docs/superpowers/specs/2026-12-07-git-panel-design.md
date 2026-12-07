# Git in a chat: the Git panel and status in the Files tree

Design, 2026-12-07. Asked by the owner on 2026-12-06: "git control … new icon to open the right side panel, for nice git GUI - get inspired by Fork. We should also see in the file [tree] unstaged, uncommitted files etc". The owner asked for a proposed first version and approved it ("lgtm"). It ships as **0.16.0**.

## Intent

The owner manages git in Fork. While Claude works in a chat, they want to see and act on the repository without leaving Threadgarden: what changed, stage it, commit, push, switch branches, glance at history. The Files tree should show each file's git state, as VS Code and Fork do.

The first version covers Fork's daily loop well and leaves the rarer tools for later.

## Goals

- A **Git** panel, a third side panel per chat next to Activity and Files, with its own icon in the chat header. Ctrl+Shift+G opens it (⌘⇧G on macOS), like VS Code's Source Control.
- **Branch bar:**
  - The current branch with ahead/behind counts against its upstream.
  - A branch menu: switch, create from here, delete a branch that is fully merged.
  - Fetch, Pull and Push buttons. A branch with no upstream shows **Publish** instead of Push.
- **Changes:**
  - Unstaged and Staged lists, with stage or unstage per file or all at once.
  - Discard for unstaged changes, behind a confirm.
  - Clicking a file opens its diff as a tab.
- **Hunk staging:** in a diff tab opened from the Git panel, each hunk gets Stage, Unstage or Discard.
- **Commit:**
  - A summary line and an optional description, Amend, and Commit (Ctrl+Enter).
  - **Commit & push** from the Commit button's menu.
- **History:**
  - The current branch's commits, newest first, with a compact graph of its merges, loading more on scroll.
  - Click a commit to see its files; click a file for that commit's diff. Copy the hash.
- **Stash:** Stash (with an optional message), the list, Apply, Pop, Drop.
- **Files tree status:**
  - Each row shows Fork-style letters and colours:
    - M modified;
    - U untracked;
    - A added;
    - D deleted (struck through);
    - R renamed;
    - a warning mark for a conflict.
  - A folder that holds changes gets a dot. Ignored files are dimmed (when hidden files are shown).
  - The markers update live.
- **Phone:** the Git panel's Changes, Commit, Pull and Push. History, Stash and hunk staging are not on the phone in this version.

## Non-goals (later versions)

- Merge, rebase, cherry-pick, interactive rebase, revert and reset to a commit.
- A merge-conflict tool. Conflicted files are marked and listed, and the user fixes them in the editor and stages them.
- Line-level staging; tags; submodules as anything but folders; LFS beyond what git does by itself.
- The all-branches graph; remotes and their settings; creating PRs with `gh`.
- Force push of any kind.
- History, Stash and hunk staging on the phone.
- Git for a folder that isn't a repository ("Not a git repository" with nothing else), and `git init`.

## Anti-goals

- No action ever loses work silently:
  - every discard and every branch delete confirms;
  - a discarded new file goes to the bin (the `files-manage` trash rules: a confirm that says "for good" where there is no bin);
  - switching branches never overwrites uncommitted changes, because git refuses and the panel offers Stash and switch.
- Push and pull never hang waiting for a password. They use the credentials the machine already has, an SSH key or a credential helper such as `gh auth setup-git`, and otherwise fail with a plain message.
- No force push, and no `--no-verify`: hooks always run.
- The panel never blocks or slows the chat. Git runs with limits, and a huge repository degrades to "too many changes to list" rather than a frozen panel.
- Nothing outside the chat's repository is touched.

## Constraints

- **Protocol stays 17.** New methods are additive under a new capability, `git`, like `files-manage` and `mcp-config`. The Rust core refuses them (REFUSED list, regenerated `methods.json`). A machine without `git` shows the icon disabled with "Update Threadgarden on ‹machine› for Git."
- **git runs through the service's guarded helper** (`packages/service/src/files/git.ts`: git by full path, `cleanEnv`, limits).
  - It gains a **write lane**: write commands for one repository run one at a time, in order, and reads wait for a running write.
  - Write commands set `GIT_TERMINAL_PROMPT=0` and remove `GIT_ASKPASS` and `SSH_ASKPASS`, as Clone does (`projects/github.ts`).
  - SSH runs with `BatchMode=yes`: `GIT_SSH_COMMAND`, unless the user's config already sets a command, in which case `-o BatchMode=yes` is added through `core.sshCommand` only when none is set.
  - Network commands (fetch, pull, push) get a longer time limit (2 minutes) than local ones.
- **The repository** is the one containing the chat's folder: `git -c safe.directory= rev-parse --show-toplevel`, the same trust rule as format on save. Protocol paths are relative to the repository top; the app shows them relative to the chat's folder where they are inside it.
- **A chat in a subfolder sees the whole repository (owner's choice A, 2026-12-07):**
  - Changes outside the chat's folder sit in their own group, "Elsewhere in the repository".
  - Those changes can be staged and unstaged, and their diffs opened, read-only from `git.diff`.
  - They can't be discarded, edited, or staged by hunk.
  - **Stage all** and the Changes counts cover only the chat's folder. The Elsewhere group shows its own count.
  - When the index holds staged files from elsewhere, the Commit button says "Includes ‹n› files from elsewhere", with the list on hover.
  - `files.*` keeps its rule: nothing outside the chat's folder is read or changed through it.
- **One repository per chat** in this version. A nested repository (a submodule or a separate repository below the chat's folder) shows as a folder.
- **The user's git config is respected:** identity, hooks, signing, `pull.rebase`, `push.default`, line endings. A commit without an identity fails with git's message and a hint to set `user.name` and `user.email`.

## Approaches

1. **The real `git` on the chat's machine, through the service (chosen).** It gives full fidelity with hooks, credential helpers, LFS, signing and config. It works on remote machines, and it reuses the guarded helper and the trust rules.
2. A JavaScript git library (isomorphic-git). It skips hooks and credential helpers, gets line endings and filters wrong, and would behave differently from the user's own git.
3. Launching Fork, or another installed GUI. It isn't a Threadgarden UI, and it can't reach remote or headless machines.

## Protocol (sketch; names are binding, field details left to the builder)

All take `sessionId`, and all fail with `NOT_A_REPO` when there's no repository.

- `git.status` → the branch (name, or a detached HEAD sha), the upstream, ahead and behind, a state (`merging`, `rebasing`, `cherry-picking`, `reverting`, `applying` or none), the default remote, whether the upstream is gone, and the entries.
  - Each entry has a path, an `orig` for renames, an index state and a worktree state, and a conflicted flag; one entry per path. Whether it is outside the chat's folder follows from `chatPrefix`.
  - Every path is a `GitPathSchema` path: no empty, `.` or `..` parts, nothing absolute, no `\`, no NUL, no leading `-` or `:`.
  - Plus `truncated` past 5,000 entries, listed with the chat's folder first so the cut falls elsewhere.
  - Built from `git status --porcelain=v2 -z --branch` (with `-uall`, so every untracked file is its own entry; ignored files come from `files.list`'s existing logic).
- `git.stage { paths }`, `git.unstage { paths }`, `git.discard { paths }`.
  - Discard restores tracked files to the index (`git restore --worktree`) and sends untracked ones to the bin.
  - Discard with any untracked path needs `trash` as in `files.delete`.
  - `git.discard` and `git.applyHunk` refuse a path outside the chat's folder (`OUTSIDE_PROJECT`).
- `git.diff { path, staged? }` (or `{ path, commit, orig? }`) → the patch for one file, in a form the diff tab can show by hunk. No `context`: hunks are always cut at git's default 3 lines, so their ids match `git.applyHunk`'s.
- `git.applyHunk { path, hunk, action: 'stage' | 'unstage' | 'discard' }`: the hunk is identified by its header and checked against the current diff. If the file changed since, the answer is `STALE` and the tab refreshes. The service applies the hunk from its own fresh diff, never from lines the client sent.
- `git.commit { summary, description?, amend }` → the new sha, or `HOOK_FAILED` with the hook's output (trimmed to its last 64 KB).
- `git.branches` → local branches with their upstream and ahead/behind; `git.checkout { branch, remote? }` (with `remote`: `git switch -c <branch> --track <remote>/<branch>`; always `git switch`); `git.createBranch { name, from? , checkout }`; `git.deleteBranch { name }`.
  - Delete uses only `-d`, and git's refusal ("not fully merged") is shown as it is.
  - Checkout refused by git because of local changes, or untracked files in the way, answers `DIRTY` with git's file list.
- `git.fetch`, `git.pull`, `git.push { publish? }`.
  - `publish` sets the upstream on the default remote: `origin`, or the only remote.
  - The pull strategy comes from the user's config. When it's unset, use `--ff-only` and say so if it fails ("The branches have diverged. Pull with merge or rebase in a terminal for now.").
  - A failure for missing credentials answers `AUTH`.
  - A pull that stops on conflicts answers `CONFLICT`, and the status shows the merge or rebase.
  - A push the remote refuses as not a fast-forward answers `REJECTED` ("The remote has new commits. Pull first.").
- `git.log { skip, limit }` → commits (sha, parents, author, time, summary) for the current branch (`--first-parent` off, so merges show their second parent's commits once), plus a `more` flag, in `--topo-order`. The app draws the graph from the parents and keeps each sha once across pages.
- `git.show { sha }` → the commit's full message and its files with their states. Each file's diff comes from `git.diff { path, commit, orig? }`. At most 5,000 files (`truncated`).
- `git.stash { message?, includeUntracked }` → `{ stashed, sha? }` (nothing to stash is `stashed: false`), `git.stashList` (each with its `sha`), `git.stashApply { index, expect, pop }`, `git.stashDrop { index, expect }`.
  - `expect` is the stash's sha: when `stash@{index}` is another stash now, the answer is `STALE`.
  - An apply that conflicts answers `CONFLICT` and keeps the stash.
- **Event:** `git.changed { sessionId }`. The service sends it when `.git/HEAD`, `.git/index` or the refs change, or after its own write commands. The app then asks `git.status` again. File edits already reach the app through `files.changed`, and the panel refreshes status after those settle (300 ms, one request at a time, as the Changed list does).

## App

- **The panel**, top to bottom:
  - **The branch bar.**
  - **Changes:** Unstaged and Staged, each with a count and Stage all or Unstage all.
    - Rows show the status letter and the file icon. On hover they show Stage or Unstage and Discard.
    - Space stages or unstages the focused row; Enter opens its diff.
  - **The commit box:** a summary, then a description that grows. Commit stays disabled until something is staged; with Amend ticked, an empty stage is allowed.
  - **History:** collapsed by default, remembered.
  - **Stashes:** collapsed, with a count.
- **The "Claude is working" hint:** while the chat's agent is mid-turn, a small line above Commit reads "Claude is working in this chat". It never blocks.
- **Diff tabs from the panel** are a new diff source (`git:unstaged`, `git:staged`, `git:commit:<sha>`) beside the existing ones. Each hunk has its buttons in the gutter of the unified view and in the side-by-side view. After an action, the tab shows the new diff, and an empty one says "No changes."
- **Confirms:**
  - Discard: "Discard changes to ‹file›?". For several files, "Discard changes to ‹n› files?". Untracked files also get the bin line.
  - Branch delete: "Delete branch ‹name›?"
  - Stash drop: "Drop ‹stash›?"
- **Errors:** git's own message, trimmed, in a small bar in the panel, with Dismiss. Plain lines replace git's text for:
  - `AUTH`: "Push needs a login on ‹machine›. Set up an SSH key or run `gh auth setup-git` there.";
  - `NOT_A_REPO`;
  - a leftover `index.lock`.
- **The Files tree:** the status letter right-aligned on each row, in the theme's colours. Folders get a dot when any file below them has changes. It works in both the tree and the Changed lists, from the same `git.status`.
- **Keyboard and help:** Ctrl+Shift+G (⌘⇧G) toggles the panel for the focused chat, and Ctrl+Enter commits from the commit box. Both are listed in the help.

## Left to the builder

- How the graph is drawn: lanes from parents, kept simple and readable in all themes.
- The exact component split, and how `git.status` is cached and shared between the panel and the tree.
- Watching `.git`: a worktree `.git` file, packed refs, and a `.git` folder outside the chat's folder.
- Performance:
  - a 50,000-file repository must keep the panel responsive;
  - status runs with `--untracked-files=normal`;
  - a `truncated` list says "Too many changes to list; showing the first 5,000."
- Tests:
  - real temp repositories in the service, covering every method and every error code;
  - a bare repository as `origin` for fetch, pull, push and publish;
  - a hook that fails;
  - a diverged pull;
  - a stash round trip;
  - hunk stage, unstage and discard, including a stale hunk;
  - the app: the panel, the tree markers, the confirms and the old-machine note;
  - e2e on the mock: stage, commit, see it in History.
- Screenshots in dark and light, desktop and phone.

## Calls made after the builder check

A reviewer read this as the builder; these are the lead's calls on its questions.

- **A merge, rebase or cherry-pick in progress:** a bar at the top of the panel names it ("Merging feature/x", "Rebasing: 3 of 7") and lists the conflicted files.
  - **Merge:** Commit concludes it, with the box filled from `MERGE_MSG`.
  - **Rebase or cherry-pick:** Commit is replaced by **Continue**, which is enabled once no file is conflicted.
  - **Every state** has **Abort**, behind a confirm.
  - Two methods, `git.continue` and `git.abort`, run with `GIT_EDITOR=true`, so the existing message is kept. They also apply to a revert or a `git am` in progress (`reverting`, `applying`).
  - Nothing else from those tools is in this version.
- **Amend on a pushed commit:** Amend is disabled when HEAD is already on its upstream, with the reason "Already pushed: amending it would need a force push." `git.status` reports whether HEAD is pushed: reachable from any remote-tracking ref (`git branch -r --contains HEAD`), and false with no remote.
- **Stash and switch:** it stashes with `includeUntracked: true`. The stash stays behind, named "Before switching to ‹branch›". A line in the panel says where the changes went and offers Apply. Nothing pops by itself, so a switch never ends in a conflict.
- **Remote branches:** the branch menu also lists remote-only branches under their remote, after a Fetch. Checking one out creates the local tracking branch (`git.checkout { branch, remote }`: `git switch -c <name> --track <remote>/<name>`).
- **How live the tree markers are:** status is asked again on these:
  - `git.changed` and `files.changed`;
  - the end of each of the agent's tool calls that can write (Edit, Write, MultiEdit, NotebookEdit, Bash, and Codex patch and command);
  - window focus and turn end;
  - every 10 s while the Git panel or the Files panel is showing (one request at a time; skipped while one is running).

  No recursive watch of the worktree.
