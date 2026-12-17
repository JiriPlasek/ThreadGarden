# Start a Claude + Codex team from New chat

Date: 2026-12-16. Branch: `feat/new-chat-team` (off `main` at 0.19.0).

## Intent

Today a team chat can only be made from an existing chat. The owner starts a
new chat with a throwaway prompt (".") to get into it, switches agents to create
the Codex partner, opens **Team settings**, and only then sends the prompt
they wanted to start with. The first real prompt can't go to the team.

New chat should offer **Claude + Codex** next to Claude and Codex. With it,
every team setting is chosen in the dialog, and the first message is the
team's first turn.

## Goals

- A third agent choice in New chat: **Claude + Codex**.
- In the dialog: team mode, who starts, each agent's model, effort and
  permission mode, max rounds, goal turn budget, and both roles. These are
  the same settings as the chat's Team settings.
- The first message goes out as a team turn (`chat.teamSend` semantics).
  A first message starting with `/goal` opens the shared goal with the chosen
  budget.
- Works in all three tabs: Existing folder, New project, Clone.
- Works on the phone too. The phone uses the same `NewChatDialog.svelte`
  (its `isPhone` mode) and has its own Agent team setting, so the same rules
  apply there. (The owner asked "why not the phone?" after approving. It was
  first excluded by mistake.)
- The dialog keeps the last team choices between opens, the way it already
  keeps the last runtime and model. Roles come prefilled from the last ones
  used.

## Non-goals

- Starting a team on an Off/away machine. Unlike single-agent chats, a team
  chat is not queued for a machine that isn't connected.
- Storing team mode, rounds or goal budget on the service. They stay desktop
  state, as in the chat today.
- Any change to how a running team behaves.

## Anti-goals

- A team chat that half-exists: one agent created and the other missing,
  or a chat with no team turn and a lost prompt. Creation is all or nothing,
  and the owner's prompt is never lost.
- Changing or breaking `chat.create` for the phone, the Off-machine queue or
  retries.
- Showing **Claude + Codex** where it can't work: with the experimental Agent
  team setting off, on a machine without the capability, or without the Codex
  CLI.

## Approaches

1. **New service call `chat.createTeam`** (chosen). One request carries the
   folder, both agents' choices, the lead, the team settings and the first
   message. The service creates the pair with both agents waiting to start,
   names the chat and starts the team run. Client-made ids make retries safe.
   It is advertised by a new capability, so older machines hide the option.
2. **A `team` field on `chat.create`.** The service work is the same, but
   `chat.create` also serves the phone, the Off-machine queue and retries.
   Giving it a second meaning risks all of those. Rejected.
3. **Desktop-only, chaining today's calls.** Not possible: `chat.create`
   always sends a message, and `chat.switchAgent` needs an existing chat and
   flips the active agent. It would need approach 1 anyway, split into three
   calls that can fail halfway. Rejected.

The owner said "let's get to work" and left the how to Claude. Approach 1 is
Claude's call.

## Design

### What the owner sees

```
Agent      [ ✳ Claude ] [ ◎ Codex ] [ ✳◎ Claude + Codex ]
── only for Claude + Codex ──
Team mode  [ Smart split ▾ ]     Starts  [ Claude ▾ ]
Claude     [ Opus 5.5 ▾ ] [ high ▾ ] [ Auto ▾ ]
Codex      [ gpt-…   ▾ ] [ med  ▾ ] [ Don't ask ▾ ]
▸ Team settings · 3 rounds max   (rounds, goal budget, roles)
┌ What should the team do? ─────────────────────┐
```

- **Team mode** offers the chat's team modes without "X only": Smart split
  (when the machine has `agent-team-split`), Both answer, By @mention, and
  "X leads". The labels name the agent chosen in **Starts**.
- **Starts** (Claude by default) is the active agent: the one that answers
  first, plans first or leads. In the chat it is the agent whose session is
  active in the pair.
- Each agent row has a model picker and a permission-mode picker, the ones New
  chat already uses for that runtime, including Codex's "Don't ask
  permissions" label and the bypass confirmation. It also has an **effort
  picker**, which New chat doesn't have today. Its options come from the
  chosen model, the way the chat's team rows build them (`modelChoices`).
  *Claude's call:* the effort picker is only for the team rows. Single-agent
  New chat keeps sending users to the chat header for effort.
- **Team settings** folds away max rounds, goal turn budget (only with
  `agent-team-goal`) and both roles. It matches the chat's Team settings and
  follows the same rules, for example no rounds for Smart split or @mention.
  Reuse the chat's markup where practical.
- The composer placeholder becomes "What should the team do?". `/model` and
  `/permissions` in the first message keep opening the dialog's pickers, here
  the leading agent's.

### Availability

Offer **Claude + Codex** only when all of these hold:
- the Agent team experimental setting is on (on the phone, the phone's own
  setting);
- the chosen machine's service is connected and advertises the new
  capability;
- the machine offers Codex (it found the Codex CLI and has Codex models).

If the machine disconnects while the choice is shown, sending refuses with
a clear message instead of queueing.

### Protocol

New capability `agent-team-create` (next to the other team capabilities in
`packages/protocol/src/continuation.ts`), added at runtime like
`agent-team`. New method:

```
'chat.createTeam': {
  cwd: string,
  claude: { sessionId, model?, effort?, permissionMode? },
  codex:  { sessionId, model?, effort?, permissionMode? },
  lead: 'claude' | 'codex',
  // the chat.teamSend fields minus sessionId:
  text, images?, mode, goalTurns?, rounds, claudeRole?, codexRole?,
} -> { sessionId }   // the lead's id
```

Both ids are client-made (`newChatSessionId`, the Codex one with a Codex
model), so a retried request returns the same chat. `mode` takes the same
values as `chat.teamSend` (`goal` when the text starts with `/goal`). The
protocol version doesn't change: the capability gates the method.

### Service

In `packages/service/src/server/handlers/chat.ts`, next to `chat.create`:

1. Validate the same way `chat.create` does: model matches id runtime, choices
   normalized, `requireRunnable` for both runtimes, sign-in problems for both,
   folder exists. Validate the team fields the way `teams.send` does,
   before creating anything.
2. Retry: if both ids are already a pair in that folder, return the lead's
   id. If either id is known in any other shape, refuse (`INVALID_PARAMS`).
3. Create both sessions as **database rows only, with no process**, in one
   transaction. This is not what `chat.switchAgent` does: for a fresh pair it
   calls `host.create`, which starts a process right away. Write an indexed
   session row in `cwd` for each, and a pair in `agent_pairs` with the lead
   as `active_id` and `first_id`, both `pending = 1`. Save each agent's model
   and effort (`saveAgentChoices`) and permission mode (`db.setPermissionMode`;
   `host.permissionModeOf` reads it back). This needs a new DB method, for
   example `db.createAgentPair(lead, other, …)`.
4. Name the chat from the first message, as `chat.create` does
   (`nameChat`), and set the title on both rows.
5. Start the run with `teams.send({ sessionId: lead, ...teamFields })`. The
   send path then starts each pending session with its saved choices
   (`db.agentPending` → `host.create`). The resume check (`deps.resumeCheck`)
   must not block a session that has never run. Cover this with a test.
6. **All or nothing** (*Claude's call*). Steps 1–2 throw before anything is
   created. If step 5 throws, the service stops any process it started for
   the two ids, deletes the rows from step 3, and rejects. The dialog then
   still holds the prompt, and a retry with the same ids starts clean. Once
   `teams.send` has accepted the run, later failures show in the chat as
   `teamStatus.error`, as they do for any team turn. On a retry, a pair that
   already exists in that folder returns the lead's id only once its team run
   was accepted. That way a retry never reports "created" without a team turn.

`changed([lead, other])`, `markSeen` and catalog invalidation follow
`chat.create` and `chat.switchAgent`.

### Desktop

- `NewChatDialog.svelte`: the third agent choice and the team fields. On
  send, call a new `chats.createTeam(...)` (in `chats.svelte.ts`). It sends
  `chat.createTeam`, then opens the lead's chat and its peer. It seeds
  mode, rounds and goal budget on the `AgentTeam` that `ChatView` will look
  up: `teamFor(claudeChatState, machineId, codexId)`, always keyed by the
  **Claude** chat's `ChatState`. When Codex leads, that object is `chat.peer`,
  which is only linked after both chats load (`chats.svelte.ts`, the
  `agentPair` linking in `open`). So seed it after that link exists. Seeding
  it on another object opens the chat as "X only". Roles are written under
  the key #193 uses (`threadgarden.teamRoles.[machine,claude,codex]`).
- The team pick (mode, lead, rounds, goal budget, roles, and each agent's
  model, effort and permission mode) is kept between opens like `runtime` and
  `model`. As there, model picks are kept only for the same machine.
  *Claude's call:* roles prefill from the last ones typed in this dialog. A
  chat's Team settings edits don't change them. Saved roles have no
  timestamps, so "the last ones saved anywhere" would need a new global key.
- New project and Clone check that **both** runtimes are runnable before the
  folder is made. Today they pass only one model to `requireRunnable`. Do it
  in the dialog from the machine's model list, and the service checks again.
- The chat opens on the lead's session, in team mode, with the first team
  turn running.
- New project and Clone: create or clone first, as today, then
  `chat.createTeam` in the new folder.

### Docs

Update `docs/architecture.md` (team section and protocol methods) and the
service README if it lists methods.

## Tests

- Protocol schema tests for `chat.createTeam`.
- Service: creates a pending pair with the right active and first ids, choices
  and permission modes; a retry returns the same chat; a conflicting id is
  refused; invalid team fields are refused before anything is created; a team
  send failure removes the rows and stops any started process, and a retry
  with the same ids then succeeds; no process starts before the first team
  turn; the first team turn starts the lead with its saved model, effort and
  permission mode, and the resume check doesn't block it.
- Desktop unit: the option's availability rules (desktop and phone settings),
  the request built from the dialog, seeding of team state, and choices kept
  between opens.
- e2e (mock service): New chat → Claude + Codex → settings → send, then the
  chat opens in team mode with the chosen settings and a running team turn.

## Left to the builder

- Exact component split for the shared Team settings markup.
- Whether the dialog fetches Codex models in the same call as Claude's (it
  already loads both runtimes' models for the folder).
- Error copy, following the existing team and new-chat messages.
