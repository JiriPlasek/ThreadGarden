# Git blame in the editor

Short design, approved by the owner on 2026-12-05 ("do the inline + gutter toggle"). Ships in 0.15.0.

## Intent

When reading a file in a chat, the owner wants to see who changed a line, when, and why, the way GitLens shows it in VS Code.

## Decided

- **Inline blame on the cursor's line.** Faint text at the line's end reads "‹author›, ‹relative time› · ‹commit title›". A line that differs from HEAD reads "You · not committed yet". The text follows unsaved edits: map the saved file's blame through the doc's changes (CodeMirror `ChangeSet.mapPos`), and a line typed since the last save reads "not committed yet". Use the theme's muted colour, never covering code. It shows only for the cursor's line, after a short pause while moving (~150 ms).
- **Hover on the inline text:** the commit's short hash with a copy button, the author and email, the absolute date, and the full message.
- **Blame toggle** in the file tab's toolbar ("Blame", an icon button): a gutter left of the line numbers with each line's author and age. The first line of each run of the same commit shows it; the others are blank. Each commit gets a shade by age, newest strongest. Hovering a gutter entry gives the same commit card. The toggle is remembered for the whole app.
- **Setting:** Settings → "Show blame on the current line", on by default. The gutter toggle is separate.
- **Protocol (17, unreleased, so additive is fine):** method `files.blame` takes `{ sessionId, path }` and returns `{ lines: { commit: string | null, author, authorMail, time, summary }[] , commits }`. Only `null` means not committed yet. Deduplicate commit details into a map if smaller. Capability `files-blame`. The Rust core refuses it. A machine without it shows nothing (no error), and the toggle says "Update Threadgarden on ‹machine› for blame".
- **Service:** run `git blame --porcelain -- <path>` with git by full path (`gitWith`), `cleanEnv` and `-c safe.directory=` reset as in format on save. Use a 5 s timeout and an output cap. Cache by file path, size, mtime and HEAD. Confined to the chat's folder.
- **Outside a git repo, untracked files, binary or too big:** no blame. The toggle is disabled, with a reason on hover.
- **No phone version.**

## Approaches

1. **The inline line plus the gutter toggle (chosen).**
2. The inline line only: smaller, but no way to scan a file.
3. A blame side panel: too heavy next to Files and Activity.

## Left to the builder

- Relative time wording: reuse the app's existing formatter.
- Colours per theme: check every look, dark and light.
- Performance on a 5,000-line file: the gutter must not slow scrolling. Use CodeMirror's `gutter` with `lineMarker` and memoise.
