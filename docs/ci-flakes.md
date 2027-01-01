# Known CI flakes

Checks that have failed without a code bug, and what to do about each. The
`/ci-triage` skill reads this file. Add a section when a new flake is
confirmed; mark one fixed with the commit that fixed it.

Before calling any e2e timeout a flake, download the failure artifact
(`gh run download <id> -n playwright-<target>`) and read `error-context.md`,
the page snapshot taken at the failure. One timeout that looked like a flake
turned out to be a real crash ("Something went wrong"), visible only there.

CI runs once per commit (a branch through its pull request, `main` on push),
so a "twin" run exists only when a commit was seen by both. Playwright retries
a failed test once on CI; a test that passes on retry is reported as flaky,
not failed.

The e2e specs run in the `bundle` job. On a pull request that job runs only
them; on `main` and in a release it builds the installers first, so a
packaging mistake can show up on `main` after a green pull request. That is a
real failure, not a flake. Lint and type-check run only in `check (ubuntu-22.04)`.

## Windows e2e: `openApp` stuck at 250 chats

- **Test and job:** first e2e spec (`activity.spec.ts`), `openApp`, in
  `bundle (windows-latest)`.
- **Symptom:** the Active count stays at a low number (250, 62) instead of
  1001 for the whole 60 s wait.
- **Cause:** the mock is still indexing on a slow runner. The count looked
  stuck because a full sync announces its chats in one `sessions.changed` at
  the very end, and until 2026-12-02 the places counts refreshed only on that
  (and on a new project), not on `index.progress`. Locally the mock's first
  index of 1001 chats takes about 4 s.
- **Status:** open, not seen in the 40 failed runs before 2026-12-02. The e2e
  retry added in 9a45bcc may absorb it; the counts now also follow
  `index.progress`, so a slow index shows as a climbing count.
- **Do:** `gh run rerun <id> --failed`; merge when green.

## Windows: `main.test.ts` "retries a failed listener start on the next tick"

- **Test and job:** `packages/service/test/main.test.ts`, in
  `check (windows-latest)` (seen during the machine-update work, and on PR #86,
  2026-12-02).
- **Symptom:** the listener comes up on its port, but `service.json` never
  shows the new `remotePort` within the poll (`expected undefined to be <port>`).
- **Cause (likely):** on Windows, renaming the temp file over `service.json`
  fails with `EPERM` while another handle has it open; the test reads it every
  50 ms. The write wasn't retried, so the file stayed stale (only a log line).
  Real readers (the desktop, an antivirus scan) can hit the same.
- **Status:** fixed by `replaceFile` (retries a replacing rename on Windows for
  about a second), used by every atomic write in the service.
- **Do:** if it shows again, the cause is something else: read the job log.

## Windows: core `an_oversized_frame_is_refused` (Rust)

- **Test and job:** `apps/desktop/src-tauri/core/tests/server.rs`, in
  `rust (windows-latest)` (PR #81, 2026-12-03), and on the owner's Windows PC.
- **Symptom:** `not refused: Error("IO error: An existing connection was
  forcibly closed by the remote host. (os error 10054)")`.
- **Cause:** Windows resets (RST) a socket closed with unread data in it, here
  the rest of the oversized frame, so the client can see the reset before the
  core's 1009 close frame. The frame is refused either way.
- **Status:** fixed: the test accepts a reset on Windows only.

## Windows e2e: pairing a second machine

- **Test and job:** `machines.spec.ts` "pair with a second machine...", times
  out at `Permission request: Bash`, in `bundle (windows-latest)` only.
- **Status:** fixed (e5fbab4). It was a real crash, not a flake: the page
  snapshot showed "Something went wrong - each_key_duplicate". The message list
  keyed a queued row by its message id, and the user item arrives in a separate
  update, so slow runners rendered both at once.
- **Do:** if it fails again, it is a new cause. Download the artifact and
  investigate.

## `mock-main.test.ts` remote service

- **Test:** "mock service --remote ... keeps its fixed code live"
  (`expected [] to deeply equal [['tg-cli', ...]]`).
- **Status:** fixed (d8f2b0f, PR #7). The indexer listed projects only after
  its last batch.
- **Do:** if it fails again, it is a new cause; investigate rather than re-run.

## Windows: `release.test.ts` sumsFor timeout

- **Test and job:** `release.test.ts > sumsFor > lists every file but
SHA256SUMS...`, 5007 ms against a 5000 ms limit, in `check (windows-latest)`.
- **Seen on:** a release run, where it blocked the draft and publish jobs.
- **Status:** open. Service tests have a longer timeout on CI since 9a45bcc;
  not seen since.
- **Do:** `gh run rerun <id> --failed` also re-runs the skipped dependent jobs.

## macOS: `file-index.perf.test.ts` event-loop stall

- **Test and job:** "building a 200,000-entry listing never stalls the event
  loop", 501 ms against a 150 ms budget, in `check (macos-latest)`.
- **Status:** open; the twin run passed.
- **Do:** rerun the failed job. If it repeats across commits, a budget or the
  code needs a look.

## Windows: `move/transfer.test.ts` 9 MiB chat

- **Test and job:** "a 9 MiB chat moves in 3 parts", `check (windows-latest)`.
  Also seen locally under load.
- **Status:** open; the twin run passed.
- **Do:** rerun the failed job.

## Phone tests on macOS in PR #251

Two timing issues in `phone.spec.ts` were fixed in PR #251.

- In run `53183631380`, two thread navigation tests found both their own
  “Show threads” button and one for the previous coordinator. Stopping a
  thread can leave it winding down, so the service skipped the archive.
  The fixture now checks the archive result and each test targets its own row.
- In run `53187384664`, “Needs you and Running list across machines” left
  session-7 as soon as the dev server command appeared. The final reply then
  arrived unread, correctly putting the chat in both lists. The test now waits
  for the server to be running with the reply seen. Each attempt uses fresh
  chats to avoid inheriting a permission request or a warning on resume.

## e2e: phone list row after Back

- **Test and job:** `phone.spec.ts` "a chat opens from a machine, and back
  returns to its list", in all three `bundle` jobs at once (PR #70,
  2026-11-29).
- **Symptom:** after Back, `session-3`'s row is not found: the virtual list
  draws only rows near its viewport, and chats other specs made sit above it.
- **Status:** open; seen once, and the re-run passed.
- **Do:** rerun the failed jobs. If it repeats, find the row with `chatRow`
  (which scrolls) instead of expecting it drawn.

## macOS and Windows e2e: `!` command on a paired machine

- **Test and job:** `shell.spec.ts` "a command on a paired machine shows its
  output once, live", in `bundle (macos-latest)` and `bundle (windows-latest)`.
- **Symptom:** the shell block (`[data-shell-block]`) never appears, or
  "Runs on Ubuntu" never shows; the retry fails too.
- **Seen on:** PRs #49, #54, #52 (2026-11-29/30), #80 and #82 (2026-12-02).
- **Cause:** the test, not the app. It waited for the mock's reply text, which
  Ubuntu's session-19 already showed (mcp.spec.ts says hello there), so it
  typed the `!` line while its own message was still being sent; the box
  ignores Enter until a send returns. A retry always failed: the first try had
  ended the chat seconds before, so the message asked "Continue this chat
  here?" first. Separately, the row search could find This PC's session-19
  before Ubuntu's chats were listed.
- **Status:** fixed (PR #95): the test opens the chat from Ubuntu's tg-cli,
  answers Continue here, and waits for the box to clear and End session.
- **Do:** if it fails again, it is a new cause.

## Ubuntu: `tests/power.rs` bridge test

- **Test and job:** `nothing_else_on_the_bridge_is_touched` (power.rs:469), in
  `rust (ubuntu-22.04)` (PR #58, 2026-11-30).
- **Status:** open; seen once.
- **Do:** rerun the failed job.

## Windows: `tests/power.rs` wait cleared meanwhile

- **Test and job:** `a_wait_for_details_cleared_meanwhile_sends_nothing`
  (power.rs:341, `waitMs: 0`), in `rust (windows-latest)` (`main`, efae6bd,
  2026-12-01).
- **Cause:** the test left only a 1-2 s wait, and the slow runner's set-up
  used it up before `turn_on` asked.
- **Status:** fixed (70ca113): a 5-6 s wait.
- **Do:** if it fails again, it is a new cause.

## Not a flake: `codex-adapter.test.ts` tool output while running

- **Test and job:** "shows reasoning summaries and tool output while the
  native tool is still running", `resultText` `"hel"` instead of `"hello"`, in
  `check` on Ubuntu (a PR run) and Windows (`main`, f6d7ae0, 2026-12-01).
- **Cause:** a race in the test: output deltas are batched since #59, and the
  test checked the output right after waiting only for the reasoning text.
- **Status:** fixed (70ca113): the test waits for the output too.
- **Do:** if it fails again, it is a new cause.

## Windows: `windows-updater.test.ts` failure record

- **Test and job:** "records failure and removes pending state"
  (`{"detachFails":true}`), in the Windows `check` job of PR runs (2026-12-01;
  again 2026-12-11 on #169, `expected false to be true`).
- **Status:** open; seen twice, passed on re-run.
- **Do:** rerun the failed job.

## Windows: `pty.real-module.test.ts` real command

- **Test and job:** "runs a real command in a PTY", exit code -2147483644
  instead of 0 (pty.real-module.test.ts:56), in `check (windows-latest)` (PR
  #90, 2026-12-02; PR #110, 2026-12-04).
- **Status:** open; seen twice, each time passed on the next run of the PR.
- **Do:** rerun the failed job.

## Windows: `titles.test.ts` refinement naming call

- **Test and job:** "after the first turn a small model names the chat
  (sessions.changed)", `oneShots` length 1 instead of 2 (titles.test.ts:153),
  in `check (windows-latest)` (PR #73, 2026-12-01).
- **Cause:** after the fourth message the test gave the refinement call a
  fixed 50 ms; the slow runner asked later.
- **Status:** fixed (3f59431): it waits for the call.
- **Do:** if it fails again, it is a new cause.

## Not a flake: bypass confirmation button "at the dialog's side"

- **Test and job:** `bypass-permissions.spec.ts:40`, the gap to the dialog's
  right edge `24.4` and `26.1` (limit `< 24`), in `ci / bundle (macos)` of the
  first v0.13.0 release run (2026-12-01), both tries; the release stopped
  before the draft.
- **Cause:** dialogs zoom in from 95% as they open. The test measured the
  button, then the dialog, while it was still growing, so a slow runner read
  them at different sizes. Reproduced locally by slowing animations 20× and
  pausing between the two measurements (`28.7`).
- **Status:** fixed (1c5a21b): the `opened()` helper waits for the dialog's
  animations before measuring; `appearance.spec.ts` (the Settings dialog at
  least 900 px wide) uses it too, as a dialog mid-zoom reads up to 5% narrow.
- **Do:** a dialog measured right after it opens should go through `opened()`.

## Not a flake: preview placement e2e, "follow badges near the top"

- **Test and job:** `attachment-tags.spec.ts:70`, the gap `-352` or `-396`
  instead of `6` (the preview opened above the badge), in `bundle (macos)` (PR
  #73) and every full local run on Ubuntu; passed alone. Its CI retry then
  failed on two `[Pasted text #1 +100 lines]` badges.
- **Cause:** the test needs the badge scrolled near the top, but only about one
  screen of text sat below it (one long message, clamped past 3,000
  characters), so whether it got there depended on the fonts' wrapping. Near
  the bottom the preview rightly opens above.
- **Status:** fixed (3f59431): three shorter messages below it, a check that
  the badge reached the top, and the newest badge, so a retry works.
- **Do:** if it fails again, it is a new cause; download the artifact.

## Not a flake: preview placement e2e, the badge moving while measured

- **Test and job:** `attachment-tags.spec.ts:70` again, passed on retry, in
  `bundle (ubuntu-22.04)` (PR #95: the badge stuck at `368` px from the top)
  and `bundle (macos-latest)` (PR #98: "Element is not attached to the DOM",
  then the gap `-352` on the retry), 2026-12-02/03. Locally 4 in 20 with
  `--repeat-each 20`.
- **Cause:** the test sent its four messages back to back (since 3f59431),
  and it started while the test before's turn still ran, so its messages
  waited in the queue. The trace shows the badge in a "Queued message" row at
  the send; when Claude read it, the row was drawn again, and the replies
  streamed in while the test scrolled and measured. That uncovered two real
  bugs. A scroll the browser had not reported yet (its event comes with the
  next frame) was undone when the queue changed first: the list put the view
  back where it was, and stayed there. And a preview followed its badge only
  on a scroll or resize event, so when the badge moved without one (the
  window resized, the layout settling a frame later), the preview stayed
  where it was, hidden or above the badge.
- **Status:** fixed (PR #100). The list keeps a scroll it has not heard of yet
  (`message-scroll.spec.ts` holds the service's messages to land one in
  between); a preview follows its badge every frame. The test sends each
  message once the turn before has ended, and scrolls up to the badge.
- **Do:** if it fails again, it is a new cause; download the artifact.

## Not a flake: smoke "Last 24 hours" header

- **Test and job:** `smoke.spec.ts` waiting for the "Last 24 hours" section
  header, then `timeline.spec.ts` failing after it (a permission left waiting),
  in `bundle` on Windows or macOS (2026-11-30, also on `main`).
- **Cause:** the mock history weighted its dates by the machine clock's weekday
  and hour, so its shape moved with when the run started; with the chats
  earlier specs touch kept on top, "Last hour" outgrew the list's drawn window.
- **Status:** fixed (bebbd03, 1c6f9cb): the weighting reads a fixed UTC anchor,
  and the spec finds the header by scrolling.
- **Do:** if it fails again, it is a new cause; download the artifact.

## Local only: machine under load

- Full service and desktop suites fail with timeouts and garbled typing, a
  different set each run, when the PC is busy (games running, or
  `pnpm -r test` running desktop and service in parallel). The same files pass
  alone, and CI passes. Headless start-up tests in service (`main.test.ts`,
  `power/idle.test.ts`, `power/shutdown.test.ts`) hit the 5 s timeout this way.
- **Do:** run the failing file alone before suspecting the code.

## Not a flake: macOS job "fails" at exactly 15 minutes

- **Symptom:** `check (macos-latest)` or `rust (macos-latest)` "fails" at
  exactly 15 min with no steps.
- **Cause:** the job is `cancelled` and `runner_name` is empty: no macOS runner
  was ever assigned. It can repeat on re-run.
- **Do:** check `gh run view <id> --json jobs`. A job with no steps and no
  runner is neither a pass nor a code failure. If another run of the same
  commit passed the same jobs, that is enough evidence to merge; otherwise wait
  and rerun.

## Windows: `chat-open.perf.test.ts` service start

- **Test and job:** the `beforeAll` of `test/perf/chat-open.perf.test.ts`
  (`startService`) timed out at 60 s, in `check (windows-latest)`, during
  `test:perf`.
- **Seen on:** #114 (2026-12-04), a change with no service code.
- **Status:** open; the rerun passed.
- **Do:** rerun the failed job.

## Windows: `analytics.test.ts` "rejects an unknown range"

- **Test and job:** `packages/service/test/server/analytics.test.ts` "rejects
  an unknown range", in `check (windows-latest)`.
- **Symptom:** not kept: the failed run isn't among the branches' runs in
  `gh run list` any more. The test starts a whole service and waits up to 5 s
  (`eventually`) for the indexer to list the 30 mock chats before its one
  check (`analytics.get` with range `14d`); on a slow runner that wait is the
  likely part to run out.
- **Seen on:** the 0.15.0 work (2026-12-04/05), a change with no analytics
  code.
- **Status:** open; seen once.
- **Do:** rerun the failed job. If it repeats, the test doesn't need the
  indexed chats: check the range before waiting for them.

## macOS: `machines-settings.test.ts` "forgets the code and the error on every way of closing"

- **Test and job:** `apps/desktop/tests/layout/machines-settings.test.ts`
  "forgets the code and the error on every way of closing", in
  `check (macos-latest)`.
- **Symptom:** `Test timed out in 5000ms`. The test opens Add machine, pairs,
  waits for the error and closes the dialog, twice (Cancel, then Esc), with a
  `userEvent` step each time.
- **Seen on:** PR #126 (`feat/editor-groups`, 62d97f6d, 2026-12-05), a change
  that doesn't touch Settings; the next commit passed.
- **Status:** open; seen once. Since PR #151, every desktop test has 15 s
  on CI.
- **Do:** rerun the failed job. If it repeats, give the test a longer timeout
  (it does two rounds of dialog steps) rather than looking for a bug.

## macOS: `watch.test.ts` "tells the connection when a watched file changes"

- **Test and job:** `packages/service/test/files/watch.test.ts` "tells the
  connection when a watched file changes, is deleted and comes back", in
  `check (macos-latest)`. Two more tests of the file failed the same way:
  "watches the Changed list's files too, without calling them open tabs" and
  "sees a change through a real recursive watch, and lets a watched file's
  folder be renamed".
- **Symptom:** `Error: timed out waiting` (watch.test.ts:45) after 10 s: the
  first change to the watched file never arrived as `files.changed`.
- **Seen on:** PR #125 (`feat/editor-keys-icons`, b9027f79, 2026-12-05), a
  change with no service code; the next commit passed. Then four times on
  2026-12-07, after the git service (#146) merged: PR #145 (f8f9c501, the
  Changed list), `main` at f4804aa4 (run 47842277150, the recursive watch)
  and e4f58488 (run 47867223966, the Changed list), and the v0.16.0 release
  run (37eb9690, run 47876449303, this test). Each rerun passed.
- **Cause:** macOS watches a folder with FSEvents, which libuv starts on its
  own thread a moment after `fs.watch` returns, reporting only changes made
  after that. A change made in between is lost, not late: the passing runs
  heard the change in 50-200 ms, the failing ones nothing in 10 s, and the
  same file's later tests passed. libuv also makes the process's one FSEvents
  stream again for every folder watched or let go of. A busy runner widens
  the gap: the git tests start many git processes, and the macOS service run
  went from about 200 s to 250 s with them.
- **Status:** fixed by PR #151. Every test that waits for a real file event
  first writes a probe file in the watched folder until it hears of it
  (`test/watch-live.ts`), then makes its real change, and doesn't count the
  probe's events. On macOS the service's watch tests also run after the
  rest, one file at a time (`vitest.config.ts`).
- **Do:** if one fails again, it is a new cause: read the log.

## Windows: `chat-groups-ui.test.ts` 5 s test timeout

- **Test and job:** `apps/desktop/tests/files/chat-groups-ui.test.ts` >
  "Ctrl+\ splits the tab in front to the right; Ctrl+Alt+Left takes it back",
  in `check (windows-latest)`.
- **Symptom:** "Test timed out in 5000ms", at 6009 ms. The test renders a
  whole chat through `chat-harness`, opens the Files panel and opens two files
  with userEvent, which is slow on the Windows runner.
- **Seen on:** `main` on push, run 47474315422 (2026-12-05).
- **Status:** fixed by #128: the `tests/files` files
  that render a chat and open files (`chat-groups-ui`, `claude-in-tg`,
  `files-ui`, `format-ui`) have a 15 s test timeout, like the phone harness
  tests.
- **Do:** if one of them times out again, read how long it took. Near 15 s,
  look for a slower step rather than raising the limit again.

## Windows: `buckets.test.ts` archived pid-less background session

- **Test and job:** `packages/service/test/server/buckets.test.ts` "an
  archived pid-less background session returns when new history is indexed,
  though Claude Code reports it unchanged", in `check (windows-latest)`.
- **Symptom:** an `eventually` wait timed out: the session never came back
  into the list in time.
- **Seen on:** PR #134 (`fix/changed-stale`, 2026-12-05), a change that
  doesn't touch history or buckets; the rerun passed.
- **Status:** open; seen once.
- **Do:** rerun the failed job. If it repeats, look at how long indexing
  takes on the Windows runner before raising the wait.

## Local: `activity.test.ts` "clicking an agent whose call is not loaded"

- **Test and job:** `apps/desktop/tests/chat/activity.test.ts` "clicking an
  agent whose call is not loaded does nothing", in a full local desktop run.
- **Symptom:** failed once in a full run under load; passed 3 of 3 on its own.
- **Seen on:** the `feat/definition` branch's full local run (2026-12-05),
  with no change to Activity. Not seen in CI yet.
- **Status:** open; seen once, locally.
- **Do:** run it alone. If it fails in CI, look for a missing wait after the
  click rather than a bug.

## macOS: `files-handlers.test.ts` "tells about the Changed list's files too"

- **Test and job:** `packages/service/test/server/files-handlers.test.ts`
  "tells about the Changed list's files too (files.watch's changed)", in
  `check (macos-latest)`.
- **Symptom:** `Error: eventually: timed out` (`test/e2e/ws-client.ts:95`):
  the change to a file in the Changed list never arrived as `files.changed`.
- **Seen on:** PR #143 (`feat/file-actions`, 77e27b03, 2026-12-06). The test
  is older than the branch, which doesn't change its path; the rerun passed.
  Again on PR #147 (`feat/vcs-panel`, c3ec2c86, 2026-12-07).
- **Cause:** the same as the `watch.test.ts` entry above: a change made
  before macOS's FSEvents watch is live is lost.
- **Status:** fixed by PR #151, as for `watch.test.ts`.
- **Do:** if it fails again, it is a new cause: read the log.

## macOS: `files-handlers.test.ts` "sends files.changed to the watching connection only"

- **Test and job:** `packages/service/test/server/files-handlers.test.ts` >
  files.\* in the service > "sends files.changed to the watching connection
  only", in `check (macos-latest)`.
- **Symptom:** `Error: eventually: timed out` (`test/e2e/ws-client.ts:95`)
  after 10 s: the change never arrived as `files.changed`.
- **Seen on:** PR #147 (`feat/vcs-panel`, bd5ea33d, 2026-12-07), a change
  with no service code; the rerun passed.
- **Cause:** the same as the `watch.test.ts` entry above: a change made
  before macOS's FSEvents watch is live is lost.
- **Status:** fixed by PR #151, as for `watch.test.ts`.
- **Do:** if it fails again, it is a new cause: read the log.

## Windows: `update/github.test.ts` "one budget covers the redirects too"

- **Test and job:** `packages/service/test/update/github.test.ts` >
  timeouts > "one budget covers the redirects too", in
  `check (windows-latest)`.
- **Symptom:** `Error: Test timed out in 15000ms.`
- **Seen on:** PR #143 (`feat/file-actions`, 77e27b03, 2026-12-06), a change
  that doesn't touch the updater; the rerun passed.
- **Status:** open; seen once.
- **Do:** rerun the failed job. If it repeats, see whether the local test
  server is slow to answer on the Windows runner before raising the limit.

## Windows: `absent.test.ts` "analytics, tray, autostart and desktop update are absent"

- **Test and job:** `apps/desktop/tests/phone/absent.test.ts` >
  desktop-only parts on the phone > "analytics, tray, autostart and desktop
  update are absent", in `check (windows-latest)`.
- **Symptom:** `Test timed out in 5000ms`, at 5673 ms. The test imports the
  whole app (`src/lib/state/app`), then renders the places, the quick
  switcher and Settings.
- **Seen on:** `main` at 6f43add6, run 47820686682 (2026-12-07), a change
  with no desktop code. The same 5 s limit stopped `appearance.test.ts` on
  macOS (PR #145, run 47786374173).
- **Status:** fixed by PR #151: on CI every desktop test has 15 s, as in
  the service (`apps/desktop/vite.config.ts`). Locally it stays 5 s.
- **Do:** if one times out at 15 s, read how long it took and look for a
  slower step rather than raising the limit again.

## Windows: `vcs/*.test.ts` 15 s test timeout

- **Test and job:** `packages/service/test/vcs/remote.test.ts` > fetch,
  pull and push > "follows pull.rebase=false: a conflict leaves the merge",
  then `vcs/branches.test.ts` > "lists local branches with their upstreams,
  then remote-only ones", in `check (windows-latest)`.
- **Symptom:** `Test timed out in 15000ms`. The test runs several real git
  commands against a local bare repository.
- **Seen on:** `main` at 19c1f05b, run 47853687530, then at 63ba1e00,
  run 47916412568 (both 2026-12-07).
- **Status:** fixed: #149 gave the fetch, pull and push tests 45 s; after
  `branches.test.ts` hit the same limit, every test of a file that imports
  `test/vcs/helpers.ts` gets 45 s on CI.
- **Do:** if one times out at 45 s, read the log: git may be waiting on
  something (a prompt, a lock) rather than slow.

## macOS: core `back_off_grows_to_60_s_and_a_network_change_resets_it` (Rust)

- **Test and job:** `apps/desktop/src-tauri/core/tests/alerts.rs`
  `back_off_grows_to_60_s_and_a_network_change_resets_it`, in
  `rust (macos-latest)`.
- **Symptom:** the panic at `tests/alerts.rs:528` printed `155.411083ms`:
  the attempt after a network change came later than the 100 ms the test
  allows.
- **Seen on:** PR #143 (`feat/file-actions`, 7eed95d5, 2026-12-06), a change
  that doesn't touch the core's alerts.
- **Cause (likely):** a busy runner; the test measures wall-clock time.
- **Status:** open; seen once.
- **Do:** rerun the failed job. If it repeats, give "at once" more room on CI.

## Service `check.test.ts`: temp folder left behind

- **Test and job:** `test/move/check.test.ts` "an update does not ask about a
  chat that only waits for its /loop", in `check` (seen on `macos-latest`; also
  on Linux during the 0.17.0 release).
- **Symptom:** every test passes, then vitest's teardown fails with "Temp
  folders the tests left behind (make them with tempDir or tempDb of
  test/temp.ts): threadgarden-check-…".
- **Cause:** an update test's background work still writes into its temp dir
  after the test removed it (a race).
- **Seen on:** 2026-12-11 (0.17.0 tag run), 2026-12-12 (run 48971947011 on
  `main`, passed on rerun).
- **Status:** fixed by #169: the test waits until its update has failed (its
  download is refused on purpose) before the temp dir goes.
- **What to do:** if it fails again, the cause is new: treat it as real.
