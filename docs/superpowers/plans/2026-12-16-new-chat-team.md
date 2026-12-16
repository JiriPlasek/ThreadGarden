# New chat: Claude + Codex team Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** New chat (desktop and phone) can start a Claude + Codex team chat with every team setting chosen up front, and the first message is the team's first turn.

**Architecture:** A new service method `chat.createTeam` (behind capability `agent-team-create`) writes a fresh pair as DB rows only (both agents pending, no process), then hands the first message to the existing `AgentTeams.send`. If that isn't accepted, it removes everything it made. The desktop dialog gets a third agent choice and a `TeamSetup` component. The team's in-memory settings (mode, rounds, goal budget) are seeded by key, so `teamFor` picks them up whichever agent leads.

**Tech Stack:** TypeScript, zod (protocol), Node + node:sqlite (service), Svelte 5 runes (desktop), vitest, Playwright e2e against the mock service.

**Spec:** `docs/superpowers/specs/2026-12-16-new-chat-team-design.md`

## Global Constraints

- Work in the worktree `c:\github\personal\threadgarden\.claude\worktrees\new-chat-team` (branch `feat/new-chat-team`). Always `cd` there explicitly. Never run git in the primary checkout.
- Use pnpm from `package.json`. Run focused tests first, then `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`.
- Commits carry no AI attribution.
- The protocol version does not change. The capability gates the method.
- Capability string: `'agent-team-create'`, exported as `TEAM_CREATE_CAPABILITY` from `packages/protocol/src/continuation.ts`.
- Composer placeholder for a team: `What should the team do?`.
- `chat.create` behaviour must not change (phone, Off-machine queue, retries).
- A team chat is never queued for a machine that isn't connected.
- `DEFAULT_GOAL_TURNS` (20) and the goal budget options `[4, 10, 20, 40, 60, 100]` and rounds `1..10` match the chat's Team settings.

## Review Focus

1. **The double send.** A lost reply makes the dialog resend the same ids. The second call must not start a second team run or report success without a run. → Task 2, test `a retry with the same ids returns the lead without a second run`.
2. **Codex leads.** The chat opens on the Codex session and `teamFor` is keyed by the Claude `ChatState` (`chat.peer`). Seeding must still land, or the chat opens as "Codex only". → Task 4, test `seeded settings reach the team when Codex leads`.
3. **The machine disconnects with Claude + Codex chosen.** Sending must refuse with a message, not queue the chat. → Task 5, test `refuses to start a team on a machine that is not connected`.
4. **First message `/goal clear`, or a bare `/goal`.** These are refused in the dialog with the same copy as the chat (`AgentTeam.message`), before any request. → Task 4, test `builds a goal request and refuses /goal clear`.
5. **A pending agent's first start is blocked by the resume check** (it never ran, so it has no transcript). → Task 2, test `the first team turn starts the pending lead with its saved choices`.

---

### Task 1: Protocol method and capability

**Files:**
- Modify: `packages/protocol/src/continuation.ts` (add the capability next to `TEAM_GOAL_CAPABILITY`)
- Modify: `packages/protocol/src/methods.ts` (add `'chat.createTeam'` after `'chat.teamStop'`)
- Test: `packages/protocol/test/schemas.test.ts`

**Interfaces:**
- Produces: `TEAM_CREATE_CAPABILITY = 'agent-team-create'`. Method `'chat.createTeam'` with params:
  ```ts
  {
    cwd: string;
    claude: { sessionId: NewChatSessionId; model?: string; effort?: string; permissionMode?: string };
    codex:  { sessionId: NewChatSessionId; model?: string; effort?: string; permissionMode?: string };
    lead: 'claude' | 'codex';
    text: string;            // trim().min(1)
    images?: ImageRef[];
    mode: 'both' | 'mentions' | 'delegate' | 'smart' | 'goal';
    goalTurns?: number;      // int 2..100
    rounds: number;          // int 1..10
    claudeRole?: string;     // max 500
    codexRole?: string;      // max 500
  }
  ```
  Result: `{ sessionId: string }` (the lead's id). Build the team fields by reusing the `chat.teamSend` shape (`.omit({ sessionId: true })`), so the two can't drift apart. The shape of `NewChatSessionIdSchema` is the one `chat.create` uses.

- [ ] **Step 1: Failing schema tests.** `chat.createTeam params` accepts a full valid request. It rejects: `rounds: 0`, `goalTurns: 101`, a `claudeRole` of 501 chars, an empty `text`, and `lead: 'both'`.
- [ ] **Step 2:** `pnpm --filter @threadgarden/protocol test -- schemas`. Expect FAIL.
- [ ] **Step 3:** Add the capability constant and the method.
- [ ] **Step 4:** Rerun. Expect PASS. Then `pnpm --filter @threadgarden/protocol typecheck`.
- [ ] **Step 5:** Commit `feat(protocol): chat.createTeam behind agent-team-create`.

### Task 2: Service: create a pending pair and start the team

**Files:**
- Modify: `packages/service/src/history/db.ts` (new method beside `switchAgent`, ~line 360)
- Modify: `packages/service/src/server/handlers/chat.ts` (handler beside `chat.create`, ~line 1217; `teams` is defined ~line 1405, so register after it)
- Modify: `packages/service/src/main.ts` (add `TEAM_CREATE_CAPABILITY` to both capability lists, ~lines 535 and 561)
- Test: `packages/service/test/history/db.test.ts` (or the file holding `switchAgent` DB tests) and a new `packages/service/test/server/create-team.test.ts`. Copy the harness (`start`, `ok`, `call`, `readyAdapter`, `promptOf`) from `packages/service/test/server/continuation.test.ts:22-100`.

**Interfaces:**
- Consumes: Task 1's `Params<'chat.createTeam'>`.
- Produces:
  - `Db.createAgentPair(lead: string, other: string): void`. Inserts both `agent_pairs` rows in one transaction: `active_id = lead`, `first_id = lead`, `pending = 1` on both, each row's `peer_id` the other.
  - Handler `'chat.createTeam'`, returning `{ sessionId: lead }`.

Handler order (spec, Service steps 1–6):
1. Each `sessionId` matches its side's runtime: `isCodexSession(codex.sessionId)` and `!isCodexSession(claude.sessionId)`. Each model, if given, matches its runtime (`isCodexModel`). Otherwise throw `INVALID_PARAMS`. Normalize choices with the same `model()`, `permissionMode()` and `effort()` helpers `chat.create` uses. Then `await requireRunnable(claude.model ?? claude.sessionId)` and the same for codex, `deps.signInProblem?.('claude' | 'codex')` (throw `CONTINUATION_ERRORS.signedOut`), and the folder `stat` check (as in `switchAgent`). If `mode === 'goal'`, `goalTurns` defaults through `teams.send`.
2. Retry. If `db.agentPair(leadId)?.peerId === otherId` and `knownCwd(leadId) === cwd`: if `teams.status(leadId).running` or the lead isn't pending, return `{ sessionId: leadId }`. Otherwise fall through to step 5, which re-sends. If either id is known in any other shape (`knownCwd(id) !== undefined` or `db.agentPair(id)`), throw `INVALID_PARAMS` with `'This conversation already exists.'`.
3. `db.upsertSession` for both, with `{ sessionId, cwd, summary: titleFrom(text), lastModified: clock() }`. The project id comes the way `chat.create` gets it; if that is only through `host.create`, use the catalog's project lookup for `cwd`. Then `db.createAgentPair(lead, other)`, `db.saveAgentChoices(id, { model, effort })` for each, and `db.setPermissionMode(id, mode)` for each mode given.
4. `nameChat(lead, cwd, text, false)`, then `db.setAutoTitle(other, <same title>)` (as `switchAgent` does). Then `markSeen` both, `catalog.invalidate()`, `changed([lead, other])`.
5. `await teams.send({ sessionId: lead, text, images, mode, goalTurns, rounds, claudeRole, codexRole })`.
6. On a throw from step 5: `await host.get(id)?.close?.()` or the host's existing stop call for each id that has a live session, `db.deleteSession(id)` for both, `catalog.invalidate()`, `changed([lead, other])`, then rethrow. Steps 1–2 throw before any write.

- [ ] **Step 1: Failing DB test** `createAgentPair writes a pending pair led by lead`. Asserts `agentPair(lead)` is `{ peerId: other, activeId: lead, firstId: lead }`, `agentPair(other)` is `{ peerId: lead, activeId: lead, firstId: lead }`, and `agentPending` is true for both.
- [ ] **Step 2: Failing handler tests** in `create-team.test.ts`:
  - `creates a pending pair without starting a process`: before the first team turn is accepted, `adapter.started` holds only the lead. Afterwards `sessions.list` shows one entry, and `chat.teamStatus` for both ids reports `running: true`.
  - `the first team turn starts the pending lead with its saved choices`: `adapter.started[0].options` matches `{ model: 'opus', effort: 'high', permissionMode: 'plan' }`, and `promptOf` contains the text and `[Threadgarden team · Claude · round 1]`.
  - `Codex leads`: with `lead: 'codex'`, the first started session id starts with `codex-` and `agentPair(claudeId).activeId` is the codex id.
  - `a retry with the same ids returns the lead without a second run`: two `chat.createTeam` calls with the same ids → both return the lead, `adapter.started.length === 1`.
  - `refuses ids that already exist`: `chat.create` an id, then use it in `chat.createTeam` → `INVALID_PARAMS`.
  - `refuses a codex id on the claude side` → `INVALID_PARAMS`, with no rows written (`sessions.list` empty).
  - `removes the pair when the team does not start`: the adapter's first session throws on send (use `FakeAdapter`'s existing failure hook, or make `requireCodex` reject after step 1 by toggling it) → the call errors, `sessions.list` is empty, `db.agentPair(lead)` is undefined, and the same request then succeeds.
  - `refuses when Codex is not runnable` → `requireCodex` rejects, nothing written.
- [ ] **Step 3:** `pnpm --filter @threadgarden/service test -- create-team db`. Expect FAIL.
- [ ] **Step 4:** Implement `createAgentPair`, the handler and the capability.
- [ ] **Step 5:** Rerun the focused tests (PASS), then `pnpm --filter @threadgarden/service test -- continuation agent-team main` (no regressions).
- [ ] **Step 6:** Commit `feat(service): start a Claude + Codex team in one call`.

### Task 3: Mock service support

**Files:**
- Modify: `packages/service/src/testing/mock-main.ts`. Only if `chat.createTeam` isn't reached through the real router there. Check first: the mock wraps the real service with `FakeAdapter`-like sessions, and team replies come from its `say` (~line 889).

- [ ] **Step 1:** `serviceCall('chat.createTeam', …)` from a scratch Playwright test, or a mock unit test, gets the replies `Claude completed its team turn.` / `Codex completed its team turn.`.
- [ ] **Step 2:** If it already works, skip the task and note it in the PR. Otherwise wire it the way `chat.teamSend` is wired, and commit `test(mock): chat.createTeam`.

### Task 4: Desktop state: request builder, seeding, kept choices

**Files:**
- Create: `apps/desktop/src/lib/components/new-chat/team-setup.svelte.ts`
- Modify: `apps/desktop/src/lib/state/agent-team.svelte.ts` (seeding by key)
- Modify: `apps/desktop/src/lib/state/chats.svelte.ts` (add `createTeam`)
- Test: `apps/desktop/tests/new-chat/team-setup.test.ts`, `apps/desktop/tests/chat/agent-team.test.ts`

**Interfaces:**
- Produces, in `agent-team.svelte.ts`:
  - `teamKey(machineId: string, claudeId: string, codexId: string): string`. Factor out the key `teamFor` builds today (`threadgarden.teamRoles.` + JSON tuple).
  - `seedTeam(key: string, seed: { mode: AgentTeam['mode']; rounds: number; goalTurns: number; claudeRole: string; codexRole: string }): void`. Writes the roles to localStorage under `key` (as `saveRoles` does) and keeps mode, rounds and goalTurns in a module `Map<string, …>`. `teamFor` applies and deletes that seed when it builds a new `AgentTeam` for the key. Keying by string rather than `ChatState` is what makes Codex-led chats work: the Claude `ChatState` (`chat.peer`) doesn't exist yet when the dialog sends.
- Produces, in `team-setup.svelte.ts`:
  - `class TeamSetup` with `$state` fields `mode: 'smart' | 'both' | 'mentions' | 'delegate'` (default `'both'`; `'smart'` only offered with `SMART_TEAM_CAPABILITY`), `lead: Runtime = 'claude'`, `rounds = 3`, `goalTurns = DEFAULT_GOAL_TURNS`, `claudeRole = ''`, `codexRole = ''`, and per agent `{ model: string; effort: string; permissionMode: string }` (`claude`, `codex`; permission default `'default'`). One module-level instance (`teamSetup`) lives across dialog opens, like the dialog's `runtime` and `model`. It holds `machineId` and clears model and effort picks when the machine changes.
  - `TeamSetup.request(o: { cwd: string; text: string; images: ImageRef[]; claudeId: string; codexId: string; claudeModel?: string; codexModel?: string }): Params<'chat.createTeam'>`. Same text rules as `AgentTeam.message`: a `/goal` text → `mode: 'goal'` + `goalTurns`; a bare `/goal` throws `'Describe the goal after /goal.'`; `/goal clear` throws `'Use Stop all for a shared goal or switch to Claude only for /goal clear.'`. Roles are trimmed and omitted when empty, empty effort is omitted, and an empty `images` is omitted.
  - `teamOffered(o: { teamSetting: boolean; connected: boolean; capabilities: readonly string[]; codexOffered: boolean }): boolean`. True only when all four hold (with `TEAM_CREATE_CAPABILITY` in `capabilities`).
- Produces, in `chats.svelte.ts`:
  - `createTeam(p: Params<'chat.createTeam'>, machineId: string, seed: Parameters<typeof seedTeam>[1]): Promise<string>`. Throws `'Connect to this machine to start a team.'` when `this.api?.status !== 'open'` (never queues). Calls `seedTeam(teamKey(machineId, p.claude.sessionId, p.codex.sessionId), seed)` **before** the request. Sends `chat.createTeam`, `stickToBottom(lead)`, `await this.open(lead)`, and returns the lead id.

- [ ] **Step 1: Failing tests**
  - `team-setup.test.ts`: `builds a createTeam request from the setup` (exact object for lead codex, mode delegate, rounds 2, roles `' Review '` → `'Review'`, effort only for claude); `builds a goal request and refuses /goal clear`; `teamOffered needs the setting, a connection, the capability and Codex` (one case per false input); `clears model picks on another machine`.
  - `agent-team.test.ts`: `seeded settings reach the team when Codex leads`: `seedTeam(teamKey('m', 'c1', 'codex-1'), { mode: 'smart', rounds: 5, goalTurns: 40, claudeRole: 'Plan', codexRole: 'Test' })`, then `teamFor(new ChatState('c1'), 'm', 'codex-1')` has those values, and a second `teamFor` for a new `ChatState('c1')` doesn't re-apply the mode (the seed is consumed; roles persist through storage as today).
- [ ] **Step 2:** `pnpm --filter desktop test -- team-setup agent-team`. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Rerun. Expect PASS.
- [ ] **Step 5:** Commit `feat(desktop): team setup state for New chat`.

### Task 5: Desktop UI: the dialog

**Files:**
- Create: `apps/desktop/src/lib/components/new-chat/TeamSetup.svelte`
- Modify: `apps/desktop/src/lib/components/NewChatDialog.svelte` (agent choice ~line 250, `create` ~line 525, `startChat` ~line 425, `onControl` ~line 535, the template's Agent/Model/Permission rows)
- Optionally extract the Team settings fieldset of `apps/desktop/src/lib/components/chat/TeamControls.svelte:143-198` into `apps/desktop/src/lib/components/chat/TeamSettingsFields.svelte`, used by both. This is left to the builder by the spec.
- Test: `apps/desktop/tests/new-chat/team.test.ts` (render tests in the style of `tests/new-chat/start.test.ts`)

**Interfaces:**
- Consumes: Task 4's `teamSetup`, `teamOffered`, `chats.createTeam`; `modelChoices`-style effort options for a model (see `apps/desktop/src/lib/components/chat/model-choices.ts`; build them from the dialog's `ModelChoice` list for the chosen model).
- UI copy and roles (tests select by these):
  - Third segment in the Agent radio group: label `Claude + Codex`, shown only when `teamOffered(...)`. The `teamSetting` comes from `settings.agentTeam` (on the phone this is already the phone's own setting).
  - `combobox` `Team mode`, with options `Smart split` (capability-gated), `Both answer`, `By @mention`, `<Lead> leads`.
  - `combobox` `Starts`, with options `Claude`, `Codex`.
  - Per agent: `combobox` `Claude model`, `Claude effort`, `Claude permission mode`, and the same with `Codex`. Codex's bypass label is `Don't ask permissions`. Choosing bypass on either opens the existing `BypassPermissionsDialog`.
  - `button` `Team settings`, with `aria-expanded`. Inside: `Max rounds` (hidden for smart and mentions), `Goal turn budget` (only with `TEAM_GOAL_CAPABILITY`), `Claude role`, `Codex role`.
  - Composer placeholder `What should the team do?`.
  - `/model` and `/permissions` in the first message focus the **lead's** model and permission pickers. `/effort` focuses the lead's effort picker instead of the "chat header" message.
- Send path: in `create()`, when the team is chosen, every tab ends in a new `startTeam(send, at)` instead of `startChat`. It makes both ids with `newChatSessionId(claudeModel)` / `newChatSessionId(codexModel ?? 'codex:default')`, kept in a `pendingTeam` like `pendingNew` so a resend after a lost reply reuses them. It calls `target.chats.createTeam(teamSetup.request(...), target.machineId, seed)`, then opens the tab on the lead and focuses its composer as `startChat` does. New project / Clone: before `projects.create` or clone, refuse with `CODEX_MISSING` when `!codexOffered`. The service checks again.

- [ ] **Step 1: Failing render tests** (`team.test.ts`):
  - `offers Claude + Codex only with the team setting, the capability and Codex`.
  - `starts a team with every setting`: choose Claude + Codex, Starts Codex, Team mode `By @mention`, Codex model `Codex Fast`, Claude effort `high`, Claude role `Plan`, type `Check it`, send → `chat.createTeam` is called with the matching params, and the tab opens on the codex id.
  - `refuses to start a team on a machine that is not connected`: api status `'closed'` → error text `Connect to this machine to start a team.` and no request.
  - `keeps the team choices for the next open`.
  - `resends with the same ids after a failure`.
  - `shows Claude + Codex on the phone with the phone's team setting` (use the phone test env from `apps/desktop/tests/phone/settings.test.ts`).
  - Layout: each agent's three pickers wrap below its name on a narrow screen (`flex-wrap`), and Team settings starts folded. Checked by the phone render test asserting `Team settings` has `aria-expanded="false"`.
- [ ] **Step 2:** `pnpm --filter desktop test -- new-chat/team`. Expect FAIL.
- [ ] **Step 3:** Implement `TeamSetup.svelte` and the dialog changes.
- [ ] **Step 4:** Rerun (PASS), then `pnpm --filter desktop test -- new-chat` (no regressions in `start`, `clone`, `new-project`, `away-machine`).
- [ ] **Step 5:** Commit `feat(desktop): start a Claude + Codex team from New chat`.

### Task 6: e2e, docs, full checks

**Files:**
- Modify: `apps/desktop/e2e/team.spec.ts` (new test)
- Modify: `docs/architecture.md` (team section and protocol methods list)
- Modify: the service README, only if it lists methods (`grep -n "chat.teamSend" packages/service/README.md`)

- [ ] **Step 1: e2e** `New chat starts a Claude + Codex team with its settings`. `mock.agentTeam` enabled, the Agents setting `Claude and Codex together` checked (as in the existing test), open New chat, choose `Claude + Codex`, set `Team mode` to `Both answer`, expand `Team settings` and set `Max rounds` to `1`, type `Check the workspace together.`, press Enter. Expect `Claude completed its team turn.` and `Codex completed its team turn.` visible, the region `Agent team` showing combobox `Team` with value `both`, and no `[Threadgarden team ·` text.
- [ ] **Step 2:** `pnpm --filter desktop test:e2e -- team` (PASS).
- [ ] **Step 3:** Update the docs.
- [ ] **Step 4:** Full checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`. All pass. Record the counts for the handoff.
- [ ] **Step 5:** Commit `docs: New chat teams`.
