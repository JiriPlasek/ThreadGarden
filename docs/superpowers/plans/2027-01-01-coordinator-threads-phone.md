# Coordinator and threads, part 3 — Phone implementation plan

**Outcome** — Tap a coordinator's arrow to see its threads in one column. Answer a question or review a change there, then use Android Back to return to the same group and search. Approving a plan from either device settles it on both.

[Approved design](../specs/2026-12-30-coordinator-threads-design.md) · [Desktop and shared components](2027-01-01-coordinator-threads-desktop.md) · [Phone guide](../../phone.md)

Build on part 2. The phone runs the same Svelte app against paired services. The Android core owns connection and alerts. Each coordinator and its threads stay together on the selected machine. No phone-side agent, worktree, approval queue or second implementation of review.

## Navigation contract

```text
Places → Chats → Ship 0.23                          tap the title
              ↘ Threads in Ship 0.23 → Hide projects   tap the arrow, then Answer

‹ Chats                  Threads in Ship 0.23
  Needs you · 1
  Codex   Hide projects               Answer
          threads/hide-projects
  Ready for review · 1
  Claude  Rewind files                Review
          3 files  +42 −8
  Queued · 1
  Claude  Skills button                 Stop
```

| Entry | First Back | Next Back |
|---|---|---|
| Coordinator opened from its title | Chats | Places |
| Thread opened from the arrow's list | Threads for that coordinator | Chats |
| Standalone thread from Needs you, Running, Recent chats or an alert | Chats | Places |
| Review opened from Threads | Same Threads list | Chats |
| Threads sheet opened in the coordinator chat | Coordinator chat | Its previous level |
| Confirmation above a sheet | Dismiss confirmation | Dismiss sheet |

Treat this table as a test fixture. It describes the first two Back actions with no keyboard open. When a text field owns the Android keyboard, dismissing it must leave the answer intact.

## 1. Add an optional Threads route

- [ ] Start with `apps/desktop/tests/phone/shell.test.ts`. Cover each path above with the in-memory history and with a fake bound history. Assert push, replace and pop sequences, including a dialog open during navigation. Existing direct chat routes from Places must still pass through Chats on the way back.
- [ ] Replace the fixed depth assumption in `apps/desktop/src/lib/state/phone-nav.svelte.ts`. Carry a coordinator `ChatRef` on the Threads entry and on a child chat reached from it. Retain the plain Places → Chats → Chat path. Derive the path to the target, including Threads only for explicit group navigation. Popping restores the entry and its coordinator. Pushing a new route from a dialog reuses the dialog entry.
- [ ] Extend `apps/desktop/src/app.d.ts` and `apps/desktop/src/routes/+page.svelte` together. Serialize the same level and optional coordinator in push, replace, dialog and pop handling. Store only IDs in shallow history. Preserve queued history operations so fast Back gestures cannot skip a level. Handle old or incomplete entries by returning to a usable list.
- [ ] In `apps/desktop/src/lib/components/phone/PhoneShell.svelte` centralize explicit chat opens. Show the chat even if the tab was already active. Ensure the tabs watcher cannot push a second entry or erase the group. When an unrelated alert or Recent chat replaces a grouped chat, remove the obsolete group entry before entering the ordinary chat path. Closing the last tab and restoring tabs must still behave as before.

Run `pnpm --filter desktop test phone/shell phone/chat-tabs phone/several`. Check that the ordinary path never visits an empty Threads screen.

## 2. Step into the group from Chats

- [ ] Add `apps/desktop/tests/phone/threads.test.ts` using the paired scopes in `apps/desktop/tests/layout/harness.ts`. Test equal session IDs on two machines, a renamed coordinator, a coordinator with only separately archived threads and a queued child without a transcript.
- [ ] Enable part 2's nested list and matching count requests on the phone for capable feeds. Pass `onThreads(ref)` from the shell through `apps/desktop/src/lib/components/layout/ChatList.svelte` to `apps/desktop/src/lib/components/layout/ChatListRow.svelte`. Keep the parent title and totals, suppress inline child rows, and give the arrow an accessible name such as “Show threads in Ship 0.23”. Keep it independently operable by touch and keyboard. It must neither open a tab nor trigger row selection or change desktop fold preferences.
- [ ] Use `apps/desktop/src/lib/components/phone/PhoneNav.svelte` for the title and Back label. Add `apps/desktop/src/lib/components/phone/PhoneThreads.svelte` keyed by full coordinator reference. Resolve `scopes.get(ref.machineId)` and render inside `apps/desktop/src/lib/components/InScope.svelte`. Handle a missing machine before rendering. Never fall back to another machine with the same session ID.
- [ ] Reuse the grouped body and data from `apps/desktop/src/lib/components/chat/ThreadsPanel.svelte` and `apps/desktop/src/lib/state/chat-threads.svelte.ts`. A filtered sidebar summary is insufficient for the full group. Show the current title, state, branch, counts, errors and valid actions. Mark separately archived children. Keep queued Stop available when no chat exists. Open and Answer use the child's real reference, with Answer focusing its pending request.
- [ ] Keep Needs you and Running flat, including “in ‹coordinator›”. A child-only search returns its coordinator. Show the count and arrow, then the whole group because the server returns no matched IDs. Preserve place, query and scroll anchor by key on return. Do not retain a stale numeric row index after a live reorder. Restore group scroll after opening a child.
- [ ] Test empty, loading, read failure with retry, disconnected, removed parent and unpaired machine. Keep Back available throughout. Releasing a group view releases its subscriptions. Reopening fetches fresh data even when the previous tab stayed active.

Run `pnpm --filter desktop test phone/threads phone/places phone/several layout/sections`.

## 3. Approve on the phone and handle a second device

- [ ] Use part 2's `apps/desktop/src/lib/components/chat/items/ThreadPlanCard.svelte` in the existing docked request. Keep one interactive card. Stack selection, title and agent control at narrow widths. Allow task and copied-file details to expand inside a scrollable region. Make the mode, warnings and actions reachable with the keyboard up, at large font sizes and with safe-area padding. Use touch targets of at least 44 CSS pixels.
- [ ] Verify Auto defaults even for a Bypass coordinator, explicit Bypass confirmation, disabled unavailable agents, and no Start with zero checked rows. Back from feedback or a confirmation never submits. Restore pending draft choices when returning from another chat. A new request starts fresh.
- [ ] Test simultaneous desktop and phone responses with the same request ID. Let each side win in turn. Remove controls after settlement, show the authoritative outcome, and reconcile a dropped reply by rereading the chat. Never resend an answer on reconnect. Show a cancelled or invalid plan accurately. Cover switch-away during submission and an unavailable machine.
- [ ] Verify Settings → Machines → selected machine → Chats on the phone using the paired controls from part 2. Assert settings writes target the remote client, with no change to the phone's local preferences. Test one supported and one older service, no auto-resume capability, changing the limit, Save failure and offline state. Leave desktop-only Agents setup hidden.

Add `apps/desktop/tests/phone/thread-plan.test.ts`. Run `pnpm --filter desktop test phone/thread-plan phone/composer phone/machines-page phone/settings phone/absent`.

## 4. Review and manage threads in one column

- [ ] In `apps/desktop/src/lib/components/chat/ChatView.svelte` and `apps/desktop/src/lib/components/chat/ChatHeader.svelte` follow the Tasks sheet behavior for **Threads** inside a coordinator. Reuse the same body as the arrow list. Retain the branch, coordinator link, original task label and read-only state inside a child. Keep ordinary messages, questions and permission changes available for runnable chats.
- [ ] Present `apps/desktop/src/lib/components/chat/ThreadReview.svelte` as a full-height dialog from either entry. Show file totals first, then the selected patch in unified view. Scroll long lines within the patch. Preserve file-list position, focus and selected path on return. Use the existing dialog observer for Back and avoid a second route for the same dialog. Test Back with a confirmation stacked over a sheet.
- [ ] Exercise ready → done after a successful visible Review, observing the desktop refresh. Failed reads, opening the group, stale responses and opening a chat alone must leave Ready unchanged. If a folder disappears during review, show the reason and keep the transcript accessible.
- [ ] Confirm Stop all with the actual number waiting, working and queued. Reuse the single-stop, archive and failure paths from part 2. Cover interrupted work after a restart and an owner message releasing the queue. Disable remote actions while disconnected. Neither reconnecting nor reading the group may start work.

Follow `apps/desktop/tests/vcs/phone-panel.test.ts` for sheet tests. Run `pnpm --filter desktop test phone/threads vcs/phone-panel processes/phone-panel chat/thread-review state/buckets`.

## 5. Tell Android which chat is actually visible

- [ ] Extend `apps/desktop/tests/phone/alerts.test.ts`. Open a child, go back to Threads without changing the active tab and make that child need attention. Expect the native active chat to clear when leaving the chat. Re-enter it from the alert and verify the exact machine and child ID. Repeat with the document hidden and with another machine's identical session ID.
- [ ] `followActiveChat` in `apps/desktop/src/lib/notifications.ts` currently follows the active tab even on list screens. Supply the visible phone route alongside tab and visibility changes through `apps/desktop/src/lib/state/app.ts`. Report `(null, null)` while browsing Places, Chats, Threads or in the background. Deduplicate updates and dispose listeners. Check `apps/desktop/src/lib/state/your-turn.svelte.ts` against the same visible-chat rule so hidden chats cannot become seen from a stale tab. Preserve desktop split-pane behavior.
- [ ] Keep native alert delivery in the core. The webview adds no notifications. Verify thread Needs you alerts and coordinator replies arrive once, thread finishes stay quiet, and a thread orphaned by deletion behaves like an ordinary chat again. Check that an alert opened while a dialog is up dismisses stale controls and navigates to the intended chat.

Run `pnpm --filter desktop test phone/alerts phone/shell layout/your-turn global/notifications`.

## 6. Prove the two clients agree

- [ ] Extend `apps/desktop/e2e/phone.spec.ts`. The phone project in `apps/desktop/e2e/playwright.config.ts` only matches this spec name. Use part 2's isolated remote Git fixture and `remoteCall` for service state, `phoneCall` for local phone state. Use tap, the visible Back button and `page.goBack()`. Verify all paths in the table, a lost connection, and both orders of the two-client approval race. Check one batch of threads and one worktree per approved item.
- [ ] Run `pnpm --filter desktop test:e2e --project=phone`, `pnpm --filter desktop test:e2e --project=chromium chat-threads`, `pnpm typecheck`, `pnpm lint` and `pnpm test`. Exercise a 412 × 915 viewport and a narrower one with a long task, eight items, long paths, onscreen keyboard and dark theme.
- [ ] With the Android toolchain, run `pnpm --filter desktop android:build`. On a paired device verify Android Back, keyboard dismissal, rotation, background notification and tapping an alert after the app was closed. Record device results separately from browser results. Document the arrow, permission picker, per-machine setting, review and alert behavior in `docs/phone.md` and update `docs/architecture.md`.
- [ ] After both parts pass, use an owner-approved real batch to compare usage, owner interventions and time to ready with a usual subagent run. Keep real Windows and macOS agent runs, long Windows paths and stopping a live Codex command visible as separate checks. Multi-machine distribution remains a later design.
