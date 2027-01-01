# Coordinator and threads

Status: approved by the owner on 2026-12-30.

Lines marked **(call)** were decided by the author of this document, not by the owner.

## Intent

The owner wants Claude and Codex to truly work side by side: one chat that
splits work up, starts other chats for the parts, and gathers the results. The
idea comes from Claude Code's Projects, which can't be driven through the Agent
SDK and runs Claude only.

Today's teams don't cover this. A team is exactly one Claude and one Codex in
one shared folder and one conversation.

Success: the owner gives one chat several independent tasks from the to-do
list, approves the split once, and gets every part back ready for review,
without tracking by hand which chat does what.

## Goals

- A Claude or a Codex chat can coordinate threads of either agent.
- A thread is an ordinary chat: open it, answer it, message it, stop it.
- Threads that edit can't overwrite each other or the owner's own work.
- The chat list shows at a glance which threads belong together and which need the owner.

## Non-goals for the first version

- Threads on other machines. The next step, so nothing here may assume one machine for good.
- Replacing teams or Smart split. They stay as they are.
- Merging, opening pull requests, or resolving conflicts automatically.
- Threads that start threads, dependencies between threads, or a separate board.
- Folders without git.

## What would make it a failure

- Usage spent that the owner didn't agree to.
- Lost work: an overwritten file, or a removed worktree with changes in it.
- A chat list that is harder to read than before.

## Approaches considered

1. **Threads under a chat. Picked by the owner.** Threads are ordinary chats
   linked to a coordinator chat. Reuses chats, permissions, usage and history.
   Costs new links, tools for both agents, reports and worktrees.
2. **Grow teams to many agents.** The pair is built into storage, turn-taking
   and controls, so it is the largest rework, and many agents in one
   transcript are hard to follow.
3. **A separate board.** Best overview of large campaigns, but a second place
   to look. It can be added on top of 1 later.

## Words

- **Coordinator:** a chat with at least one thread.
- **Thread:** a chat a coordinator started. The UI never calls these
  "projects", which are folders here.
- In code, avoid a bare `thread`: Codex calls every session a thread **(call)**.

## How it works

### Starting

1. An experimental setting, **Threads**, under Agents. Off by default, per machine **(call)**.
2. With it on, the owner asks a chat to split work into threads. The agent is
   told to propose threads only when the owner asks for it **(call)**.
3. The agent calls a tool with its plan: for each thread a title, a task, and
   Claude or Codex. At most 8 threads per plan **(call)**.
4. The chat shows the plan card. The owner can untick threads, switch each
   one's agent, then **Start threads** or **Ask for changes** (which takes a
   message). The chat counts as Needs you meanwhile.
5. Nothing starts without this approval, in every permission mode including
   bypass. Adding threads later needs a new plan.

An agent that isn't installed or signed in can't be picked in the card. The
card warns when the coordinator's folder has uncommitted changes, because
threads won't have them.

**Permission mode (the owner wants a picker):** the card has one
picker for all its threads. It starts on Auto, so that each agent's own reviewer answers routine questions such as installing packages or committing, not the owner (the owner's wish, 2026-12-30). Where an agent has no Auto, its threads use Accept edits and the card says so. Bypass is never preselected. The coordinator's own mode
isn't simply copied: threads in Plan couldn't do the work, and in Ask before
acting Codex is read-only, so every edit would wait for the owner and hold a place.

**Codex limit:** Codex fixes a chat's tools when the chat starts. Every new
Codex chat gets them, and the setting is checked on each call, as the process
tools do. Only Codex chats begun before this version can't coordinate; they
work as before.

### Where a thread works

- Each thread gets its own git worktree and branch, `threads/<short-title>`,
  from the commit the coordinator's folder is on when the plan is approved. A
  number is added when the branch name is taken.
- Worktrees live in Threadgarden's data folder, not in the repository **(call)**.
  Store each thread's project: today it is worked out from the folder on disk,
  so it would be lost once the worktree is removed.
- Ignored files are missing in a new worktree. Threadgarden copies
  `CLAUDE.local.md`, `.claude/settings.local.json`, and ignored files matching
  `.worktreeinclude` when the repository has one **(call)**. Nothing else: the
  plan card says which files are copied. The thread installs dependencies
  itself. Codex has no network in its sandbox, so there this needs the owner's approval.
- If the coordinator's chat is in a subfolder, the thread starts in the same subfolder.
- A thread is told to commit its work to its branch when done, and never to push. Its task says that the owner approved installing the project's dependencies and committing on that branch, which is what the reviewer goes by.
- What a thread couldn't commit, the coordinator commits with `commit_thread`: the service does it, on the thread's branch only, with git hooks off because the thread may have edited them.

### Limits

- Three threads work at once per coordinator by default. The setting allows 1
  to 6 **(call)**. The rest show **Queued** and start in plan order.
- A thread waiting for the owner keeps its place **(call)**, so answering never
  exceeds the limit. Finished and stopped threads free theirs.
- The owner can change a thread's permission mode in the thread, as in any chat.
- Each agent uses its default model and effort for new chats **(call)**.

### Reports

- When a turn the coordinator started ends in a thread, Threadgarden sends the
  coordinator a report: title, agent, outcome (finished or failed), branch,
  changed line counts, and the thread's last message, cut at 4,000 characters.
  "Ends" follows the existing Your turn rule: the thread's agents are done, but
  a dev server left running doesn't count.
- **Turns the owner starts in a thread don't wake the coordinator (call).** What
  came of them is added to the coordinator's next turn.
- **Stop means stop (call).** After the owner stops the coordinator, reports wait
  until the owner writes to it. Threads the owner stops are shown, never
  reported by themselves, and the coordinator can't message them until the
  owner has written in that thread. Reports of threads interrupted by a service
  restart also wait for the owner.
- Reports wait while the coordinator is working or waiting for the owner. Those
  that gathered go out together as one message, so they cause one turn.
- A report is data from another agent, not an instruction from the owner. It is
  marked and quoted like a team handoff.
- Pending reports are stored, so a service restart doesn't lose or repeat them.
- **Loop guard:** the coordinator may message one thread at most 5 times
  without the owner writing in either chat. After that the tool refuses and
  the coordinator asks the owner **(call)**.
- When all threads have reported, the coordinator ends with one short list of
  what the owner should try by hand.

### The coordinator's tools

| Tool | Does | Asks the owner |
|---|---|---|
| `propose_threads` | Shows the plan card, starts what is approved | Always |
| `list_threads` | Its threads, their state, branch and changes | No |
| `read_thread` | A thread's recent messages, trimmed | No |
| `message_thread` | Sends a message to one of its threads | No, within the loop guard |
| `commit_thread` | Commits what a finished thread left uncommitted, on its branch | No |
| `stop_thread` | Stops one of its threads | No |

They reach only the coordinator's own threads. Threads don't get them. Claude
gets them through the existing in-app tool server, Codex through dynamic tools.

### Stopping and ending

- Stopping the coordinator's turn doesn't stop its threads. The Threads panel has
  **Stop all**, which also drops the queued threads.
- Ending the coordinator leaves its threads running. Their reports go out when it is next opened **(call)**.
- Archiving a coordinator archives its finished threads too, and asks first if any still works **(call)**.
- Archiving a thread removes its worktree only when there are no uncommitted
  changes, and its branch only when it has no commits of its own or they are
  merged into the branch the coordinator is on. Otherwise both stay and the UI says so.
- Once its worktree is gone, a thread's chat can be read but not continued **(call)**.
- After a service restart, a thread that was working shows as interrupted, as
  any chat does. Queued threads wait until the owner writes to the coordinator **(call)**.
- A thread cut off by a usage limit follows the existing auto-resume. It reports when it is really done.

### Not possible with coordinators and threads in this version **(call)**

Moving to another machine, switching the agent, and team modes. The UI says why
instead of offering them.

## What the owner sees

The owner picked the nested list from clickable mockups.

```
▾ Ship 0.23                    1 needs you · 2 working · 1 ready
  ├ Claude  Rewind files          Working
  ├ Codex   Hide projects         Needs you
  ├ Claude  Skills button         Working
  └ Codex   Updater flake         Ready for review
  Some ordinary chat              Your turn
```

- **Chat list, desktop:** threads sit under their coordinator, one line each:
  status, agent, title, state. The coordinator's second line has the totals and
  a fold arrow. Unfolded while a thread works or waits, folded once all are
  done; the owner's own choice wins and is remembered **(call)**. Threads don't
  also appear as rows of their own in Active or a project.
- **The coordinator's status** is the most urgent of its own and its threads': needs you, working, ready, idle.
- **Needs you and Running:** a thread appears by itself, marked "in ‹coordinator›".
- **Search:** a matching thread is shown under its coordinator, unfolded.
- **Keyboard:** threads are list items like any other. Left and Right fold and unfold.
- **Threads panel:** beside the coordinator's chat, grouped Needs you, Ready
  for review, Working, Queued, Stopped. Each entry shows the agent, what it is
  doing, branch and changes, with Open or Answer, Review, and Stop.
- **In a thread:** the header links back to the coordinator and shows the
  branch. The first message is marked as the coordinator's task.
- **Review** shows all changes in the worktree since its starting commit,
  committed or not. The existing "changed since this chat started" view covers
  only the chat's own folder and has no line counts, so it needs extending.
- **Ready for review** means finished with changes. It becomes **Done** when the
  owner opens Review, or the branch is merged **(call)**. That is stored, so
  desktop and phone agree. A thread that finished without changes is Done at once.
- **Notifications:** a thread notifies when it needs the owner, not when it
  finishes. The coordinator's own reply covers that **(call)**.
- **Phone (confirmed by the owner):** opening a coordinator's
  arrow steps into a list of its threads, because nesting is cramped there. The
  plan card works on the phone too.

## Constraints

- The service owns the state, so closing a window or a lost phone connection changes nothing.
- An older desktop or phone still works with a newer service: it sees threads as
  ordinary chats. An older service simply doesn't offer threads. Use a
  capability, as teams do, rather than a new protocol version **(call)**.
- What Auto's reviewer doesn't settle and still asks goes to the owner. The coordinator never answers permission prompts: it would be one agent vouching for another **(call)**.

## Tested before building (2026-12-30, Codex 0.177.4, Claude Code 2.1.354)

1. **Codex in Accept edits** can edit and run tests in a linked worktree, but
   can't commit there: git's data for a worktree is read-only to it, and it asked
   for approval. Making the repository's git folder writable doesn't help the
   commit, and does let Codex change git hooks and settings, so never do that.
   Installing a package failed too, as the sandbox has no network.
   **In Auto** its reviewer approved both the install and the commit, and the owner wasn't asked. Turning the sandbox's network on instead still asked twice (npm's cache and git's data are outside it), so it stays off.
2. **Waiting for an answer:** both agents held an unanswered call for 12 minutes and then went on normally. Hours are untested, so set the longest timeout Claude allows.
3. **A Claude chat begun without the tools** gets them when its process restarts.

## Order of work

1. The three tests above. Done.
2. Service: links, worktrees, limits, tools, reports.
3. Desktop: plan card, nested list, Threads panel, thread header.
4. Phone.
5. A trial on a real batch from the to-do list, compared with the usual
   subagent run: usage, how often the owner had to step in, and time until
   ready for review.

Other machines come after the trial, with their own design.

## Left to the builder

Storage layout, module boundaries, names in code, exact wording and icons, how
the list is paged with nested rows, and tests, following the repository's own practice.
