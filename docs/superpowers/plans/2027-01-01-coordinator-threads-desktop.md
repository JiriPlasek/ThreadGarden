# Coordinator and threads, part 2 — Desktop implementation plan

**Outcome** — Approve a split once, see which thread needs attention without opening its chat, and review the work on its branch. The client never starts a thread directly.

[Approved design](../specs/2026-12-30-coordinator-threads-design.md) · [Service plan](2026-12-30-coordinator-threads-service.md) · [Phone plan](2027-01-01-coordinator-threads-phone.md)

Baseline for both plans is `feat/threads` at `b0f594bf`. Use a descendant of that commit or the merged service. The [service notes](../../architecture.md#coordinator-threads) describe the behavior already implemented. All paths below start at the repository root. Run commands there. Use the existing Svelte 5, typed RPC, Vitest and Playwright setup.

## Walkthrough to build against

Set the limit to two. Ask a coordinator for three independent changes. It may be running in Bypass. It still waits for the owner.

```text
Start 3 threads?
[x] Rewind files       Claude ▾     Show task
[x] Hide projects      Codex  ▾     Show task
[x] Skills button      Claude ▾     Show task
Permissions for all    Auto   ▾
Uncommitted changes won’t be included.   Show copied files
Ask for changes                         Start 3 threads
```

After approval, let one thread ask a question. It holds its place. The owner can fold the group, switch chats, then return to the question through Needs you.

```text
▾ Ship 0.23
  1 needs you · 1 working · 1 queued
  ├ Claude  Rewind files       Working
  ├ Codex   Hide projects      Needs you
  └ Claude  Skills button      Queued
  Other chat                   Your turn
```

Answer in the thread. When a slot opens, the service starts Skills button. Opening Review on a finished change marks it Done for other clients too. No UI action merges, pushes or opens a pull request.

## Order and boundaries

Tasks 1–3 cover the service and settings. Tasks 4 and 5 can proceed independently. Tasks 6–9 share the same thread data and actions. Task 10 exercises the complete flow. Add the tests in each task first, see the expected failure, then run them again after implementation. Keep the phone's main list flat until part 3 supplies its entry point.

- All threads run on the coordinator's machine. A paired desktop can control them there. Use `ChatRef` and `chatKey` from `apps/desktop/src/lib/state/refs.ts` for every cross-machine key. Only the owning scope strips the machine ID for RPCs.
- Check `CHAT_THREADS_CAPABILITY` on that machine. `chatThreads` controls new proposals. Turning it off leaves existing threads usable. Preserve the protocol version and flat lists for old clients.
- Keep scheduling, worktrees, reports, permission enforcement and notification policy in the service. No cross-machine launch, new team mode or background client polling loop.

## 1. Settle invalid approvals accurately

- [ ] Extend `packages/service/test/chat/thread-tools.test.ts` to check both the tool result and the final permission item. Reuse its invalid answers, including null, reordered or repeated rows, edited tasks, Plan, and an unavailable agent. Expect zero starts and a denied card. Preserve valid identical rows, a plain Allow from an older client, cancellation, and one start for competing answers.
- [ ] In `packages/service/src/chat/live-session.ts` validate internal thread approvals **before** `finish` publishes `allowed`. Bind the real proposal to its pending request in `threadGuard`. Reuse `approvedPlan` in `packages/service/src/chat/thread-tools.ts`. Keep omitted input distinct from explicit malformed input. Return the validator's refusal to the tool without presenting it as owner feedback. Leave ordinary permission prompts unchanged.
- [ ] A valid approval can still fail while creating a worktree. Say “Plan approved” in settled history and show actual outcomes from the service. Check the invalid replacement after reconnect too.

Run `pnpm --filter @threadgarden/service test chat/thread-tools server/chat-threads-api`.

## 2. Count the rows that the service actually pages

- [ ] In `packages/service/test/history/catalog.test.ts` compare counts with the total top-level rows over **all** pages for each unfiltered bucket. Exercise both orders, a live unindexed chat, an absent coordinator, a hidden project, an archived child of an active chat, and On hold with an active child. Verify legacy counts without nesting.
- [ ] Give `places.counts` an optional `nest` alongside the existing `sessions.list` flag in `packages/protocol/src/methods.ts`. Forward it through `packages/service/src/server/handlers/history.ts` to `Catalog.counts(nest = false)` in `packages/service/src/history/catalog.ts`. Reuse the list's `NESTED` predicate in `countBuckets` in `packages/service/src/history/db.ts` and skip nested unindexed additions to the overlay. Keep the inexpensive path when no threads exist or nesting is off.
- [ ] Preserve `all = active`, the flat Needs you and Running counts, the tray badge and existing project activity calculations. Never subtract loaded children from a server count. Accept older services returning flat counts when they ignore the flag.
- [ ] Cover the wire default, opt-in and mixed versions in `packages/protocol/test/chat-threads.test.ts` and `packages/service/test/server/chat-threads-guards.test.ts`. Check the core contract for the optional parameter.

Run `pnpm --filter @threadgarden/protocol test chat-threads core-contract` and `pnpm --filter @threadgarden/service test history/catalog server/chat-threads-guards`.

## 3. Expose settings on the right machine

- [ ] Add `supportsChatThreads` beside `supportsAutoResume` in `apps/desktop/src/lib/projects.ts`. In `apps/desktop/src/lib/components/settings/AgentsSettings.svelte` use the existing form and Save flow for This PC. Offer **Threads (experimental)**, off by default, and **Working at once per coordinator**, integers 1–6, default 3. Explain that approval starts separate chats with their own usage, worktrees and branches, and a waiting thread occupies a slot.
- [ ] For a paired machine extend `apps/desktop/src/lib/components/machines/tabs.ts` and `apps/desktop/src/lib/components/machines/MachineDetail.svelte`. Show Chats when either auto-resume or threads is supported. Gate each section independently. Build `apps/desktop/src/lib/components/ThreadSettings.svelte` following `apps/desktop/src/lib/components/AutoResumeSetting.svelte`. Read over the selected machine's client, patch only the changed field, disable while away or saving, restore on failure and discard late replies from a previous machine. The phone reuses this.
- [ ] Mention the Git commit prerequisite and that an older Codex chat may require a new chat. Leave an existing coordinator usable after disabling Threads. Avoid sending defaults to older services. Cover Save, Cancel, reconnect, rejected patches and two machines in `apps/desktop/tests/settings/dialog.test.ts` and `apps/desktop/tests/layout/machine-tabs.test.ts`.

Run `pnpm --filter desktop test settings/dialog settings/categories layout/machine-tabs layout/machines-settings`.

## 4. Build the shared plan card

- [ ] Add `apps/desktop/tests/chat/thread-plan.test.ts`. Assert the exact outgoing payload for deselection, duplicate titles, changed agents, all selectable modes and an eight-row proposal. Test an untrusted task containing markup, long paths, no available agent, a malformed proposal, cancellation, remount and a stale second answer.
- [ ] In `apps/desktop/src/lib/components/chat/items/requests.ts` recognize the internal `permissionRequest` with `variant: 'tool'`, exact tool `mcp__threadgarden_app__propose_threads` and service request ID prefix `threads-`. Parse with `ThreadProposalSchema`. Route to new `apps/desktop/src/lib/components/chat/items/ThreadPlanCard.svelte` in `apps/desktop/src/lib/components/chat/items/RequestCard.svelte` after the docked placeholder. Preserve question, ordinary permission and ExitPlanMode paths. An unreadable internal plan can be declined, never approved through generic Allow.
- [ ] Supply the owning machine's live capability via `apps/desktop/src/lib/components/chat/context.ts`, `apps/desktop/src/lib/components/chat/ChatView.svelte` and `apps/desktop/src/lib/components/chat/MessageList.svelte`. Use `requests.draft` for selection and agent by original index, mode and feedback, scoped to session and request. Keep edits across scrolling and tab changes. Cached items may contain truncated input. Require a fresh live proposal before enabling answers after reconnect.
- [ ] Initially check all items. Show the complete task on expansion, the exact unavailable reasons, the dirty-folder warning when applicable and the list in `copies`. Render strings as text. Disable Start until every selected item has an available agent and at least one is selected. Never silently substitute agents. Explain that starting authorizes dependency installation and commits on the thread branches.
- [ ] Use one `PERMISSION_MODE_OPTIONS` picker excluding `plan`. Initialize to Auto regardless of the parent mode. Explain that Claude falls back to Accept edits if Auto proves unavailable. Require explicit confirmation via `apps/desktop/src/lib/components/BypassPermissionsDialog.svelte` for Bypass, naming all affected agents. Cancellation restores the prior selection. Neither selection nor confirmation submits the plan.
- [ ] Build `updatedInput` from the current proposal's unchanged titles and tasks, in order, and the chosen agents and mode. Validate with `ThreadPlanSchema`. Only **Start** calls `requests.respond` with `{ requestId, decision: 'allow', updatedInput }`. **Ask for changes** takes nonblank feedback and sends `{ requestId, decision: 'deny', reason }`. No Always allow, implicit Enter approval or automatic retry.
- [ ] Use `apps/desktop/src/lib/state/chats.svelte.ts` for the existing `chat.respond` path. Disable duplicate submission while awaiting settlement. On a stale request refresh the authoritative item. On transport error retain choices and verify pending status before another explicit attempt. In `apps/desktop/src/lib/components/chat/items/RequestSettled.svelte` trust the service state over the window's remembered decision. A second device cannot infer which subset was approved from the proposal.

Run `pnpm --filter desktop test chat/thread-plan interaction/requests chat/tg-permission-card`.

## 5. Nest the desktop sidebar without changing pagination

- [ ] In `apps/desktop/src/lib/state/sessions.svelte.ts`, `apps/desktop/src/lib/state/merged-list.svelte.ts` and `apps/desktop/src/lib/state/places.svelte.ts` send `nest: true` consistently for the supported, connected feed on initial fetch, refresh, subsequent pages and bucket counts. Use the feed's own hello. Rebuild on capability or connection changes. Keep offline copies, agent strip and quick switcher flat.
- [ ] Use the returned top-level items for cursors, feed lengths, stable order, recency sections and page thresholds. In `apps/desktop/src/lib/components/layout/sections.ts` project each group **after** `groupChats` into headers, root rows and visible child rows. Give a child its own typed identity and fixed height in `apps/desktop/src/lib/components/layout/VirtualList.svelte`. Recompute the visible keyboard sequence, `rowOf` and `indexOf`. Never manufacture a child summary from the parent's folder or status.
- [ ] In `apps/desktop/src/lib/components/layout/ChatListRow.svelte` add the fold control and second-line totals, omitting zeros. Combine the coordinator's own state with nested states for display only, in priority order Needs you, Working, Ready, Idle. Preserve its own unread and hold indicators. Show agent, title and state on a single indented line per child. Keep normal chat controls targeting their real chat.
- [ ] In `apps/desktop/src/lib/components/layout/ChatList.svelte` expand by default for working, waiting or queued children. Persist only explicit choices per `chatKey` on this device, with a fallback if storage fails. During search reveal returned groups temporarily because the service supplies no matching child IDs. Clearing search restores the preference. In Needs you and Running always render separate rows with “in ‹coordinator›”. Also honor standalone `threadOf` rows across archive boundaries.
- [ ] Make bare Left and Right collapse and expand, Left on a child return to its parent, and Up, Down and Enter follow visible options. Update `apps/desktop/src/lib/shortcuts.ts`. Keep click on the arrow separate from opening the chat. Preserve focus by key, active descendant, option positions, scroll and selection anchor as rows change. On fold move a hidden cursor to its parent, drop hidden selections and leave open tabs alone. Use real summaries for actionable children and bulk operations.
- [ ] Test a group at a page boundary, equal IDs on two machines, a folded result found by search, manual override across reload, keyboard traversal, bulk selection and a child becoming standalone. Include `apps/desktop/tests/layout/sections.test.ts` and `apps/desktop/tests/state/merged-list.test.ts`. Assert no per-row RPC while scrolling.

Run `pnpm --filter desktop test state/merged-list state/list-order state/state state/copy-api layout/sections layout/recency layout/interaction layout/machines-layout` and `pnpm test:perf`.

## 6. Share the thread data and actions across screens

- [ ] Add `apps/desktop/src/lib/state/chat-threads.svelte.ts` and `apps/desktop/tests/state/chat-threads.test.ts`. Bind each instance to the API of one `MachineScope` in `apps/desktop/src/lib/state/scope.ts`. Share requests by coordinator within that scope. Stop listeners on teardown. No per-machine global keyed only by session ID.
- [ ] `chat.open` and `sessions.summaries` supply `threadOf` or `threads`. A defined empty array still identifies a coordinator with separately archived children. For an open panel, phone list or thread header, call `chatThreads.list({ sessionId: coordinatorId })` for the full plan, including those children. Keep this separate from the sidebar subset. Use `position` for plan order. After initial load subscribe to relevant `sessions.changed` and reconnect, with a trailing refresh for changes during a read. Guard against out-of-order results and recheck on explicit refresh. The service may measure changes asynchronously.
- [ ] Resolve chat existence, current titles and buckets with a batched `sessions.summaries` lookup. A queued, stopped or failed row can lack a chat. A queued follow-up can have one. Keep every plan row visible and allow Stop on queued rows. Only open a tab or show chat actions for an existing chat. For the sidebar, batch ambiguous rows on demand. Treat lookup errors separately from missing chats.
- [ ] Map the operations below once. Test two machine scopes with the same IDs, interrupted requests, stale results after switching and updates after the panel closes. While disconnected show previously known data as stale, disable these operations and never queue them for later.

| Action | Target and effect |
|---|---|
| Open or Answer | Open the child's `ChatRef`. Answer focuses its pending request and sends nothing. |
| Stop | `chatThreads.stop` with the child's session ID, including a queued child. |
| Stop all | Confirm the number running, waiting and queued. `chatThreads.stopAll` takes the coordinator ID. Queued work is dropped. |
| Stop or End in the coordinator | Keep existing chat actions. Its children can continue. Reports and queued starts can wait for an owner message. |
| Review | `chatThreads.diff`, then `chatThreads.reviewed` for the child under the conditions in task 8. |

On `STOP_FAILED` show the service explanation and retry control. Refresh from the service after any stop. Avoid reporting that an operating-system command has exited based on an RPC acknowledgement.

## 7. Build the panel and thread header

- [ ] Create `apps/desktop/src/lib/components/chat/ThreadsPanel.svelte` with a reusable body that takes the coordinator reference and callbacks for opening a chat and review. Display counts, state, agent, title, branch, optional file and line counts, uncommitted marker and failure reason. Distinguish unknown counts from zero and empty branch from a removed worktree. Display all eight states exactly once. Use **Needs you**, **Ready for review**, **Working**, **Queued**, **Stopped** (show Failed and Interrupted distinctly within it) and **Done**, omitting empty sections. Keep plan order inside each section.
- [ ] In `apps/desktop/src/lib/components/chat/ChatHeader.svelte` and `apps/desktop/src/lib/components/chat/ChatView.svelte` expose a coordinator-only Threads toggle and an attention count. Follow Tasks for wide, timeline and narrow drawer layouts, including close, Escape and focus return. Extend `SidePanel` and validation in `apps/desktop/src/lib/state/workspaces.svelte.ts`. Keep Threads specific to the chat, out of the default panel for other chats in `apps/desktop/src/lib/state/settings.svelte.ts`. Restore safely when the relationship disappears.
- [ ] In a thread show its branch and a link back to its coordinator in the same scope. Refresh the link when only the parent gets a rename or removal event. Render “Coordinator’s task” on the initial top-level user message in `apps/desktop/src/lib/components/chat/items/UserItem.svelte`. Pass the first message identity through the list once the beginning of history is known. Never infer authorship from the first visible row or a text prefix alone. Exercise a long paged transcript and both providers.
- [ ] Disable Move, agent switch and team creation for both sides with an explanation. Check header, row menu, command and keyboard entry points, including `apps/desktop/src/lib/components/QuickSwitcher.svelte` and `apps/desktop/src/lib/components/MoveChatDialog.svelte`. Retain normal permission controls and messaging for present worktrees. For a removed folder keep the transcript readable, block send, resume and actions requiring the folder, and explain why. Handle service refusals if the state changed meanwhile.
- [ ] Exercise narrow and split layouts, a renamed or deleted coordinator, a reply in a thread, missing folders and worktree creation failure in new `apps/desktop/tests/chat/threads-panel.test.ts`. Preserve finish suppression in `packages/service/src/coordinator/wiring.ts`. Verify Needs you alerts, no duplicate finish alert or unread mark, and ordinary alerts after the coordinator disappears.

Run `pnpm --filter desktop test state/chat-threads chat/threads-panel chat/panel-per-chat chat/remote-chat global/notifications layout/your-turn`.

## 8. Review the whole worktree

- [ ] Add `apps/desktop/src/lib/components/chat/ThreadReview.svelte` and `apps/desktop/tests/chat/thread-review.test.ts`. Reuse it from panel and header. Show a read-only list of paths and +/− counts from `chatThreads.diff({ sessionId })`. Request a selected patch with the exact returned `path`. The base is the thread's starting commit. A chat opened in a subfolder must still show sibling changes, committed work, staged edits and untracked files.
- [ ] This endpoint returns unified patch text. Adapt hunks to `apps/desktop/src/lib/components/chat/items/DiffView.svelte` or show the escaped patch if conversion loses information. Preserve binary and mode-only changes, handle an empty diff, and bound long output. Do not feed patch text into the two-text `computeDiff` API or expose stage, revert or merge controls.
- [ ] Only after a deliberate Review opens and the current file list renders successfully for a ready thread, send `chatThreads.reviewed({ sessionId })` once for that opening. Guard the identity and state again after the read. No acknowledgement on prefetch, close before render, failure, or a stale response. Use service events to show Done. If marking fails, leave the review usable and offer retry. Re-fetch the list when a path disappears. A later turn can make it Ready again.
- [ ] Check empty, failed, removed, large, non-text and renamed files, stale path responses and reviewing from two clients. Test merged detection with the service fixtures, without computing it in the UI.

Run `pnpm --filter desktop test chat/thread-review` and `pnpm --filter @threadgarden/service test coordinator/worktrees server/chat-threads-guards`.

## 9. Archive deliberately and explain what remains

**Proposed resolution of a design difference.** Follow the service's tested cleanup policy. The original design suggests retaining both folder and branch for unmerged commits. Part 1 removes a clean, unused folder and retains the unmerged branch. Deleting a chat through history removal leaves both untouched. Keep deletion conservative because losing a history entry is no proof that a folder is safe to remove.

- [ ] In `apps/desktop/src/lib/state/buckets.svelte.ts` and `apps/desktop/src/lib/components/BucketDialogs.svelte` distinguish a single `chat.setBucket` skip with `THREADS_RUNNING` from `LIVE`. Explain the effect on finished children, offer **Stop all and archive** or Cancel. After explicit confirmation, stop all, check that work settled, then retry archive once. If still busy or the stop failed, show the reason. Keep the existing separate confirmation for ending a live coordinator. Bulk actions report skips without stopping work.
- [ ] Do not report cleanup complete when `chat.setBucket` returns. It runs asynchronously. `packages/service/src/coordinator/archive.ts` currently drops `branchKept` from `packages/service/src/coordinator/worktrees.ts`. Preserve the last known cleanup outcome per thread in `packages/service/src/coordinator/store.ts` with an additive migration, expose it optionally in `packages/protocol/src/chat-threads.ts` and `packages/service/src/coordinator/coordinator.ts`, and publish changes after settlement. Use explicit kept, removed or unknown outcomes. For old rows, partial failures or uncertain Git results, report only what is known. Label this as the archive outcome, since branches can later change.
- [ ] Explain before archive that ignored files can disappear with a clean folder. Show when a folder remains and which branch was retained. Document history deletion and how to locate leftovers with `git worktree list`. No automatic cleanup on deletion. Preserve checks for active processes, uncommitted files and unmerged work.
- [ ] Cover cancellation, partial bulk results, stop failure, live confirmation, dirty or in-use folders, clean merged and unmerged branches, deletion, and reconnect during cleanup. Test the stored outcome across restart and old database migration.

Run `pnpm --filter desktop test state/buckets layout/buckets` and `pnpm --filter @threadgarden/service test coordinator/archive coordinator/store server/chat-threads-guards`.

## 10. Run the whole desktop flow

- [ ] Extend `packages/service/src/testing/mock-main.ts` with an isolated, deterministic proposal using the real guard and temporary Git repository. Recognize it before generic plan and permission keywords. Script a question, a queued item and a change to review. Keep it reusable by the remote phone mock, and reset settings and fixtures between cases.
- [ ] Add `apps/desktop/e2e/chat-threads.spec.ts` for the walkthrough, including changes requested before approval, permission picker, nested scrolling, standalone Needs you, Review, Stop all and archive. Check no tool starts before explicit approval. Test both a supported and an older feed. Re-run ordinary chat, team and process flows. Inspect at narrow width and keyboard-only with a long title.
- [ ] Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm --filter desktop test:e2e --project=chromium chat-threads`. Record results and failures separately. Update `docs/architecture.md` and `README.md` to match delivered behavior. Keep the phone's remaining work explicit until part 3 passes.
- [ ] Hand off the working card, shared panel body, Review, machine settings, thread state, list projection and remote fixture to part 3. Leave the feature off by default.
