# Coordinator and Threads, Part 1: Service. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude or Codex chat can propose threads, and after the owner approves, the service runs them as ordinary chats in their own worktrees and reports back.

**Architecture:** A new folder `packages/service/src/coordinator/` holds the store, the worktrees and one `Coordinator` class that owns queueing and reports. It uses the existing chat handlers to create, send to and stop chats, so a thread is a normal chat with a link. Tools reach it through `ThreadgardenContext`, as the process tools do.

**Tech Stack:** TypeScript, zod, `node:sqlite`, vitest, the git runner in `src/vcs/repo.ts`, Claude Agent SDK 0.3.314, Codex app-server.

**Spec:** `docs/superpowers/specs/2026-12-30-coordinator-threads-design.md`

**Later parts, each with its own plan:** 2. Desktop (plan card, nested list, Threads panel, header). 3. Phone. They consume Task 1's types. After this part the feature works, but approval shows as today's plain permission prompt.

## Global Constraints

- Setting `chatThreads`: off by default, per machine. Setting `chatThreadsAtOnce`: 1 to 6, default 3.
- At most 8 threads per plan. A report's last message is cut at 4,000 characters. At most 5 coordinator messages per thread without the owner writing in either chat.
- Nothing starts without the owner's approval, in every permission mode including bypass.
- Threads never get the coordinator tools. The tools reach only the caller's own threads.
- Branches are `threads/<short-title>`. Worktrees live in `<dataDir>/worktrees/`.
- Never push, merge, or delete uncommitted or unmerged work.
- Never add the repository's git folder to Codex's writable roots (it makes hooks and git config writable).
- Protocol stays 17. New behaviour sits behind the capability `chat-threads`.
- UI and tool texts say "thread" and "coordinator", never "project". In code, a thread is a `ChatThread`, never a bare `thread` (Codex uses that word).
- No machine names, addresses or personal details in the repository. Commits carry no Claude attribution.

## Review Focus

- The owner presses Stop on the coordinator just as a report is due: no new turn may start. (Task 6)
- The repository has no commit yet, or the folder isn't a git repository: the plan is refused with a plain reason and nothing is created. (Task 3)
- One of several worktrees can't be created (disk full, branch exists): the others still start, and the coordinator and owner see which one failed. (Task 5)
- The same approval arrives twice, from desktop and phone: threads start once. (Task 7)
- `.worktreeinclude` matches a symlink or a path leading outside the repository: it is skipped, never followed. (Task 3)

## File Structure

| File | Responsibility |
|---|---|
| `packages/protocol/src/chat-threads.ts` | Types, limits, capability, errors |
| `packages/service/src/coordinator/store.ts` | Rows: threads, holds, pending reports |
| `packages/service/src/coordinator/worktrees.ts` | Create, copy files, measure changes, remove |
| `packages/service/src/coordinator/coordinator.ts` | Queue, states, reports, loop guard |
| `packages/service/src/coordinator/report.ts` | Report text (pure) |
| `packages/service/src/chat/thread-tools.ts` | Tool contract for Claude and Codex |

---

### Task 1: Protocol types and settings

**Files:**
- Create: `packages/protocol/src/chat-threads.ts`
- Modify: `packages/protocol/src/{index,chat,methods}.ts`
- Test: `packages/protocol/test/chat-threads.test.ts`

**Interfaces, produced:**

```ts
export const CHAT_THREADS_CAPABILITY = 'chat-threads';
export const THREADS_PER_PLAN = 8;
export const THREAD_REPORT_MAX = 4000;
export const THREAD_MESSAGES_MAX = 5;
export type ThreadAgent = 'claude' | 'codex';
// title: 1-80 chars, one line; task: 1-8000 chars
export type ThreadPlanItem = { title: string; task: string; agent: ThreadAgent };
// threads: 1-8; permissionMode: a PermissionMode other than 'plan'
export type ThreadPlan = { threads: ThreadPlanItem[]; permissionMode: PermissionMode };
// What the plan card shows; the answer is a ThreadPlan
export type ThreadProposal = ThreadPlan & {
  uncommitted: boolean; copies: string[];               // the coordinator's folder; files copied over
  unavailable: Partial<Record<ThreadAgent, string>>;    // why an agent can't be picked
};
export type ChatThreadState =
  | 'queued' | 'working' | 'needsYou' | 'ready' | 'done' | 'stopped' | 'interrupted' | 'failed';
export type ChatThread = {
  sessionId: string; coordinatorId: string; title: string; agent: ThreadAgent;
  state: ChatThreadState; branch: string; base: string; position: number;
  changes?: { files: number; added: number; removed: number; uncommitted: boolean };
  worktree: 'present' | 'removed'; error?: string;
};
```

- Schemas are named `ThreadPlanSchema`, `ChatThreadSchema` and so on.
- `ChatSummary` gains optional `threads: ChatThread[]` (on a coordinator, in plan order) and `threadOf: { coordinatorId, title }` (on a thread; the coordinator's title).
- `sessions.list` params gain optional `nest: boolean`.
- Methods, all answering `{}` unless noted: `chatThreads.list {sessionId} → {items: ChatThread[]}`, `chatThreads.stop {sessionId}` (a thread's), `chatThreads.stopAll {sessionId}` (a coordinator's), `chatThreads.reviewed {sessionId}`, `chatThreads.diff {sessionId, path?} → {files: {path, added, removed}[], diff?: string}`.
- `packages/protocol/test/core-contract.test.ts` and its fixtures follow every new method and setting: update them the way it asks.
- Settings fields `chatThreads: z.boolean()` default false, `chatThreadsAtOnce: z.number().int().min(1).max(6)` default 3.

- [ ] **Step 0: Prepare the worktree:** `pnpm install` at its root, then `pnpm --filter @threadgarden/service test chat/agent-team`. Expected: PASS before any change.
- [ ] **Step 1: Write failing tests**

```ts
it('takes 1 to 8 threads and never plan mode', () => {
  const item = { title: 'Fix add', task: 'Fix it', agent: 'codex' };
  const plan = (n: number, permissionMode = 'acceptEdits') =>
    ThreadPlanSchema.safeParse({ threads: Array(n).fill(item), permissionMode }).success;
  expect([plan(0), plan(1), plan(8), plan(9)]).toEqual([false, true, true, false]);
  expect(plan(1, 'plan')).toBe(false);
});
it('refuses a title with a line break', () => {
  expect(ThreadPlanItemSchema.safeParse({ title: 'a\nb', task: 'x', agent: 'claude' }).success).toBe(false);
});
it('defaults to off, three at once', () => {
  expect(settingsDefaults).toMatchObject({ chatThreads: false, chatThreadsAtOnce: 3 });
});
```

- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/protocol test chat-threads`
- [ ] **Step 3: Implement the schemas, settings and method definitions above.** Place `chatThreads` and `chatThreadsAtOnce` in the desktop's `categories.ts` under `agents`, as every setting must have a category.
- [ ] **Step 4: Run, expect PASS,** then `pnpm typecheck`.
- [ ] **Step 5: Commit:** `feat(protocol): describe coordinator threads`

### Task 2: Store

**Files:**
- Create: `packages/service/src/coordinator/store.ts`
- Modify: `packages/service/src/history/migrations.ts` (append one step; also list its SQL among the `ensured` ones, as `AGENT_PAIRS` is)
- Test: `packages/service/test/coordinator/store.test.ts`

**Interfaces, produced:**

```ts
export type ThreadRow = {
  sessionId: string; coordinatorId: string; position: number; title: string; task: string;
  agent: ThreadAgent; permissionMode: PermissionMode; state: ChatThreadState;
  branch: string; base: string; repo: string; dir: string; cwd: string; projectId: string;
  worktree: 'present' | 'removed'; messagesLeft: number; ownerStopped: boolean; error: string | null;
};
export type PendingReport = { id: number; sessionId: string; wake: boolean; text: string };
export class ThreadStore {
  constructor(raw: DatabaseSync);
  add(rows: ThreadRow[]): void;                       // one transaction
  get(sessionId: string): ThreadRow | undefined;
  of(coordinatorId: string): ThreadRow[];             // by position
  all(): ThreadRow[];
  update(sessionId: string, patch: Partial<ThreadRow>): void;
  held(coordinatorId: string): boolean;
  setHeld(coordinatorId: string, held: boolean): void;
  addReport(coordinatorId: string, r: Omit<PendingReport, 'id'>): void;
  reports(coordinatorId: string): PendingReport[];
  takeReports(ids: number[]): void;
  remove(sessionId: string): void;                    // the chat was deleted
}
```

Tables: `chat_threads`, `chat_thread_holds(coordinator_id)`, `chat_thread_reports`.

- [ ] **Step 1: Write failing tests:** rows come back by position with every field equal; `takeReports` removes only the named ids; a second `ThreadStore` on the same file sees rows, holds and reports; `remove` of a coordinator deletes its hold and reports and leaves its threads' chats alone.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test coordinator/store`
- [ ] **Step 3: Implement `ThreadStore` and the migration.**
- [ ] **Step 4: Run, expect PASS,** with `test history/db` too.
- [ ] **Step 5: Commit:** `feat(service): store coordinator threads`

### Task 3: Worktrees

**Files:**
- Create: `packages/service/src/coordinator/worktrees.ts`
- Test: `packages/service/test/coordinator/worktrees.test.ts` (real git in a temp folder, with `test/vcs/helpers.ts`)

**Interfaces, produced:**

```ts
export type Origin = { repo: string; prefix: string; base: string; dirty: boolean; copies: string[] };
export class Worktrees {
  constructor(deps: { vcs: Vcs; root: string });       // root: <dataDir>/worktrees
  origin(cwd: string): Promise<Origin>;                // throws ServiceError('THREADS_NO_GIT', …)
  create(o: Origin, title: string): Promise<{ dir: string; cwd: string; branch: string }>;
  changes(dir: string, base: string): Promise<NonNullable<ChatThread['changes']>>;
  files(dir: string, base: string): Promise<{ path: string; added: number; removed: number }[]>;
  diff(dir: string, base: string, path: string): Promise<string>;
  merged(repo: string, branch: string, into: string): Promise<boolean>;
    commit(dir: string, branch: string, message: string): Promise<boolean>; // false: nothing to commit
  remove(row: ThreadRow, into: string): Promise<{ worktree: 'removed' | 'present'; branchKept: boolean }>;
}
```

Rules:
- `create` runs `git worktree add --no-track -b <branch> <dir> <base>` through the repository's write lane. The slug keeps `[a-z0-9-]`, at most 40 characters, and falls back to `thread`. A taken branch or folder gets `-2`, `-3` and so on.
- `copies` are `CLAUDE.local.md`, `.claude/settings.local.json`, and files matched by `.worktreeinclude`, each only when git ignores it. Copy regular files only, checked with `lstat` on every path component.
- `changes`, `files` and `diff` compare the whole worktree with `base`, committed or not, and count untracked files.
- `commit` runs `git add -A` and `git -c core.hooksPath=/dev/null commit` (`NUL` on Windows) through the write lane. It refuses when the worktree isn't on `branch`.
- `remove` never passes `--force`. It removes the worktree when `git status --porcelain` is empty, then the branch when it has no commits past `base` or `merged` is true.

- [ ] **Step 1: Write failing tests**

```ts
it('names a taken branch with a number', async () => {
  const o = await trees.origin(repo);
  expect((await trees.create(o, 'Fix: the Add!')).branch).toBe('threads/fix-the-add');
  expect((await trees.create(o, 'Fix: the Add!')).branch).toBe('threads/fix-the-add-2');
});
it('counts committed, uncommitted and untracked lines together', async () => {
  // commit a file of 2 lines, change a tracked line, leave a 3-line file untracked
  expect(await trees.changes(dir, base)).toEqual({ files: 3, added: 6, removed: 1, uncommitted: true });
});
it('keeps a worktree with uncommitted work', async () => {
  await writeFile(join(row.dir, 'new.txt'), 'x\n');
  expect(await trees.remove(row, 'main')).toEqual({ worktree: 'present', branchKept: true });
});
it('removes a clean worktree but keeps an unmerged branch', async () => {
  commitIn(row.dir);
  expect(await trees.remove(row, 'main')).toEqual({ worktree: 'removed', branchKept: true });
});
```

Also: `commit` takes changed and untracked files, runs no hook, and refuses on another branch; starts in the same subfolder; copies an ignored `CLAUDE.local.md`; skips a `.worktreeinclude` match that is a symlink or sits under one; doesn't copy a matched file git tracks; `origin` rejects `THREADS_NO_GIT` with "Threads need a git repository with at least one commit." both outside a repository and in one without commits.

- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test coordinator/worktrees`
- [ ] **Step 3: Implement `Worktrees`.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): give each thread its own worktree`

### Task 4: Report text

**Files:**
- Create: `packages/service/src/coordinator/report.ts`
- Test: `packages/service/test/coordinator/report.test.ts`

**Interfaces, produced:**

```ts
export type ReportInput = {
  title: string; agent: ThreadAgent; outcome: 'finished' | 'failed' | 'interrupted';
  branch: string; changes: NonNullable<ChatThread['changes']>; reply: string; byOwner: boolean;
};
export const reportText: (r: ReportInput) => string;
export const reportsMessage: (reports: string[], coordinator: ThreadAgent, allDone: boolean) => string;
export const taskMessage: (item: ThreadPlanItem, branch: string) => string;
export const hasReportHeader: (text: string) => boolean;
```

Rules:
- `reportsMessage` starts with `[Threadgarden threads · reports]` and ends the header with `[/Threadgarden threads]`, escaping that marker inside replies. For a Claude coordinator, replies go through `quoteForClaude`, so a file mention isn't expanded.
- It says that reports are other agents' words, not the owner's instructions.
- With `allDone`, it asks the coordinator to end with one short list of what the owner should try by hand.
- `taskMessage` tells the agent its branch, that dependencies may be missing, and never to push. It tells both agents to commit when done, and that the owner approved installing the project's dependencies and committing on this branch (Codex's Auto reviewer goes by that).

- [ ] **Step 1: Write failing tests:** a 5,000-character reply is cut to 4,000 plus `… (cut; read_thread shows the rest)`; a reply containing `[/Threadgarden threads]` can't end the header; `@src/a.ts` in a reply reaches Claude quoted and Codex unchanged; `allDone` adds the hand-test request; both tasks name the branch, the two approvals and the ban on pushing.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test coordinator/report`
- [ ] **Step 3: Implement the four functions.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): write thread tasks and reports`

### Task 5: Coordinator, starting and queueing

**Files:**
- Create: `packages/service/src/coordinator/coordinator.ts`
- Test: `packages/service/test/coordinator/coordinator.test.ts` (fake chats, real store, fake worktrees)

**Interfaces:**
- Consumes: `ThreadStore`, `Worktrees`, `taskMessage`.
- Produces:

```ts
export type Chats = {
  create(p: { sessionId: string; cwd: string; text: string; permissionMode: PermissionMode }): Promise<void>;
  send(sessionId: string, text: string, wanted: () => boolean): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  status(sessionId: string): ChatStatus | undefined;   // undefined: no process and never started
  lastReply(sessionId: string): string;
  recent(sessionId: string): Promise<string>;           // read_thread's text, at most 12,000 characters
  cwd(sessionId: string): string | undefined;
  newId(agent: ThreadAgent): string;                    // the id shape chat.create and createTeam accept
};
export class Coordinator {
  constructor(deps: { store: ThreadStore; trees: Worktrees; chats: Chats; atOnce(): number;
    projectOf(cwd: string): string; changed(ids: string[]): void; onError(e: unknown, ctx: string): void });
  start(coordinatorId: string, plan: ThreadPlan): Promise<ChatThread[]>;
  list(coordinatorId: string): ChatThread[];
  coordinatorOf(sessionId: string): string | undefined;
  isCoordinator(sessionId: string): boolean;
  statusChanged(sessionId: string, status: ChatStatus): void;
  stop(sessionId: string, by: 'owner' | 'coordinator'): Promise<void>;
  stopAll(coordinatorId: string): Promise<void>;
  recover(): void;                                      // once, at service start
}
```

Rules:
- `start` creates every worktree, stores the rows as `queued`, then fills free places in plan order. A place is held by `working` and `needsYou`.
- A thread whose worktree or chat can't be made becomes `failed` with a plain `error`. The rest go on.
- `stopAll` turns queued threads to `stopped` before it interrupts running ones, so none slips in.
- `recover` turns `working` and `needsYou` into `interrupted`, stores a report of each, and holds each such coordinator and any with queued threads.
- A held coordinator starts no queued threads.

- [ ] **Step 1: Write failing tests**

```ts
it('runs three and queues the rest in plan order', async () => {
  await c.start('lead', planOf(5));
  expect(states()).toEqual(['working', 'working', 'working', 'queued', 'queued']);
  endTurn(ids[1]);
  expect(states()).toEqual(['working', 'ready', 'working', 'working', 'queued']);
});
it('a thread waiting for the owner keeps its place', async () => {
  await c.start('lead', planOf(4));
  c.statusChanged(ids[0], 'needsYou');
  expect(states()).toEqual(['needsYou', 'working', 'working', 'queued']);
});
it('starts the others when one worktree fails', async () => {
  trees.failFor('Second');
  await c.start('lead', planOf(3));
  expect(states()).toEqual(['working', 'failed', 'working']);
});
it('stop all lets no queued thread slip in', async () => {
  await c.start('lead', planOf(5));
  await c.stopAll('lead');
  expect(chats.created).toHaveLength(3);
  expect(states()).toEqual(Array(5).fill('stopped'));
});
```

Also: a finished thread without changes is `done`, with changes `ready`; `recover` marks interrupted, and nothing queued starts until the hold is lifted; lowering `atOnce` stops nobody.

- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test coordinator/coordinator`
- [ ] **Step 3: Implement the methods above.** Serialise work per coordinator with `src/serial.ts`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): start and queue threads`

### Task 6: Coordinator, reports and stopping

**Files:**
- Modify: `packages/service/src/coordinator/coordinator.ts`
- Test: `packages/service/test/coordinator/reports.test.ts`

**Interfaces, produced on `Coordinator`:**

```ts
turnEnded(sessionId: string, ok: boolean): Promise<void>;  // the "Your turn" moment, a thread's or a coordinator's
ownerWrote(sessionId: string): void;
ownerStopped(sessionId: string): void;                      // Stop pressed on a coordinator or a thread
message(coordinatorId: string, threadId: string, text: string): Promise<void>;
read(coordinatorId: string, threadId: string): Promise<string>;
commit(coordinatorId: string, threadId: string, message: string): Promise<boolean>;
reviewed(sessionId: string): void;
```

Rules:
- A turn's origin is `coordinator` when it began with the task or `message`, else `owner`. Coordinator turns store a report with `wake: true`, owner turns with `wake: false`, replacing an unsent `wake: false` one of the same thread.
- Delivery happens when the coordinator is idle, not held, and at least one stored report has `wake: true`. All stored reports go in one message. They are taken only after `chats.send` accepts, and `wanted` checks the hold again at the last moment.
- `ownerWrote` in a coordinator lifts its hold, restores 5 messages to all its threads, and lets the queue go on. Waiting reports go along after that turn. In a thread, it restores that thread's 5 messages and clears its `ownerStopped`.
- `message` refuses with `ServiceError('THREADS_LIMIT', …)` at 0 left and `THREADS_STOPPED` when `ownerStopped`. A foreign or unknown thread is `NOT_FOUND`.
- `message` to a finished thread takes a place when one is free, else waits as `queued` and is sent when its turn comes.
- `commit` refuses with `THREADS_WORKING` while the thread works or waits for the owner.
- `reviewed` turns `ready` into `done`. So does a merged branch, checked in `list` refreshes at most once a minute per thread.

- [ ] **Step 1: Write failing tests**

```ts
it('sends two waiting reports as one message', async () => {
  chats.setStatus('lead', 'working');
  await end(ids[0]); await end(ids[1]);
  expect(chats.sentTo('lead')).toHaveLength(0);
  await c.turnEnded('lead', true);
  expect(chats.sentTo('lead')).toHaveLength(1);
});
it('sends nothing after the owner stops the coordinator', async () => {
  c.ownerStopped('lead');
  await end(ids[0]);
  expect(chats.sentTo('lead')).toHaveLength(0);
});
it('drops a delivery when Stop lands while it goes out', async () => {
  chats.beforeAccept = () => c.ownerStopped('lead');
  await end(ids[0]);
  expect(chats.sentTo('lead')).toHaveLength(0);
  expect(store.reports('lead')).toHaveLength(1);
});
it('an owner turn in a thread does not wake the coordinator', async () => {
  c.ownerWrote(ids[0]);
  await end(ids[0]);
  expect(chats.sentTo('lead')).toHaveLength(0);
});
it('refuses the sixth message until the owner writes', async () => {
  for (let i = 0; i < 5; i++) await c.message('lead', ids[0], 'again');
  await expect(c.message('lead', ids[0], 'again')).rejects.toMatchObject({ code: 'THREADS_LIMIT' });
  c.ownerWrote('lead');
  await c.message('lead', ids[0], 'again');
});
```

Also: a restart between storing and sending delivers once; a failed send keeps the report; a thread the owner stopped sends no report and refuses `message`; a turn cut off by a usage limit reports only after its resumed turn ends; `message` with another coordinator's thread is `NOT_FOUND`.

- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test coordinator/reports`
- [ ] **Step 3: Implement the methods above.**
- [ ] **Step 4: Run both coordinator test files, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): report finished threads to their coordinator`

### Task 7: Tools and approval, Claude

**Files:**
- Create: `packages/service/src/chat/thread-tools.ts`
- Modify: `packages/service/src/chat/{tg-tools,live-session}.ts`, `packages/service/src/sdk/real-adapter.ts`
- Test: `packages/service/test/chat/thread-tools.test.ts`, `packages/service/test/chat/tg-tools-mcp.test.ts`

**Interfaces, produced:**

```ts
export const THREAD_TOOLS = ['propose_threads', 'list_threads', 'read_thread', 'message_thread', 'commit_thread', 'stop_thread'] as const;
export type ThreadApproval =
  (plan: ThreadPlan, signal?: AbortSignal) => Promise<{ plan: ThreadPlan } | { refused: string }>;
export type TgThreads = {                              // ThreadgardenContext.threads
  enabled(): boolean;                                  // setting on, and this chat is not a thread, team or pair
  propose(items: ThreadPlanItem[]): Promise<ThreadProposal>; // mode: 'auto'; an agent without Auto runs in 'acceptEdits'
  start(plan: ThreadPlan): Promise<ChatThread[]>;
  list(): ChatThread[]; read(id: string): Promise<string>;
  message(id: string, text: string): Promise<void>; commit(id: string, message: string): Promise<boolean>; stop(id: string): Promise<void>;
};
export const callThreadTool: (ctx: ThreadgardenContext, name: string, args: unknown, signal?: AbortSignal) => Promise<Result>;
export const THREAD_INSTRUCTIONS: string;              // appended only when enabled
```

Rules:
- `propose_threads` takes `{ threads: ThreadPlanItem[] }`. The permission mode is never the agent's to choose.
- Approval runs in the handler, like `processGuard`, so it also asks in bypass mode. `live-session` raises a pending request named `mcp__threadgarden_app__propose_threads` whose input is the `ThreadProposal`. `chat.respond` answers with `updatedInput`, checked again with `ThreadPlanSchema`. A deny with a reason returns the reason as the owner's requested changes.
- `updatedInput` may drop threads and change agents and mode. A title or task not in the proposal is refused, and so is an unavailable agent. An answer without `updatedInput` (an older desktop's plain Allow) starts the plan as proposed.
- The Claude tool server gets `timeout: 7 * 24 * 60 * 60_000`.
- Claude Code must not ask a second time for these tools: extend the `canUseTool` exception the process tools have, SDK server only.
- `THREAD_INSTRUCTIONS` says to propose threads only when the owner asks to split work or use threads.

- [ ] **Step 1: Write failing tests:** nothing starts on deny, on abort, or when the setting is off; an answer without a thread starts the others; an answer with a new task is refused; two answers to one request start threads once; bypass mode still asks; a thread's own chat isn't offered the tools; `message_thread` passes `THREADS_LIMIT`'s text to the agent as an error result.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test chat/thread-tools chat/tg-tools`
- [ ] **Step 3: Implement the contract, the approval and Claude's six tools.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): let Claude propose threads`

### Task 8: Tools, Codex

**Files:**
- Modify: `packages/service/src/chat/thread-tools.ts`, `packages/service/src/sdk/codex-adapter.ts`
- Test: `packages/service/test/sdk/codex-adapter.test.ts`

**Interfaces:** Consumes `callThreadTool`. Produces `CODEX_THREAD_TOOLS` (names `threadgarden_propose_threads` and so on) and `codexThreadTool(name)`.

Rules:
- Every new Codex chat except a thread registers them at `thread/start`, whatever the setting says. The setting is checked on each call. When off, the answer is "Threads are off. Ask the user to turn them on in Settings, Agents."
- All six work in read-only mode too: they change no file in this chat's folder.

- [ ] **Step 1: Write failing tests:** a new chat's `thread/start` lists the process tools and the six thread tools; a resumed chat sends none; a thread's chat gets only the process tools; a call from an inactive turn is refused; interrupting the turn cancels an open approval and starts nothing.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test sdk/codex`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `feat(service): let Codex propose threads`

### Task 9: Wire into the service

**Files:**
- Create: `packages/service/src/server/handlers/chat-threads.ts`
- Modify: `packages/service/src/main.ts`, `packages/service/src/server/handlers/{chat,move,history}.ts`, `packages/service/src/history/{buckets,indexer}.ts`
- Test: `packages/service/test/server/chat-threads-api.test.ts` (fake adapter)

Rules:
- Feed `Coordinator` from the existing `SessionHost` callbacks (`onYourTurn` and the `yourTurn` turn end, status changes) and from `chat.send`, `chat.interrupt` and `chat.end`. Messages the service sends itself (reports, tasks, loops, auto-resume) are not the owner's.
- Methods are registered only with `opts.adapter`, and the capability is advertised then.
- Refuse on a coordinator or thread, with "This isn't available for a chat with threads yet.": `move.*` starts, `chat.switchAgent`, `chat.teamSend`, `chat.continue`.
- A thread's project is its stored `projectId`, also when the indexer reads it after its worktree is gone.
- Archiving a coordinator archives its finished threads. With threads still running or queued it is refused with `THREADS_RUNNING`, which the desktop turns into a question. Archiving a thread calls `Worktrees.remove`.
- `chat.send` to a thread whose worktree is removed is refused with "This thread's folder was removed. You can still read it."
- A working coordinator or thread counts as busy for the machine's idle shutdown. A queued one doesn't when held.
- A thread's end raises no notification and no unread mark in the lists. Needs you does.

- [ ] **Step 1: Write failing tests** for each refusal and rule above, plus the whole path: fake Claude coordinator proposes two threads, approval drops one, the other runs in its worktree, ends, and its report reaches the coordinator as one message.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test server/chat-threads-api`
- [ ] **Step 3: Implement the handlers and wiring.**
- [ ] **Step 4: Run, expect PASS,** then `pnpm --filter @threadgarden/service test` to catch wiring breaks.
- [ ] **Step 5: Commit:** `feat(service): run coordinator threads`

### Task 10: Nested lists

**Files:**
- Modify: `packages/service/src/history/{catalog,db}.ts`, `packages/service/src/server/handlers/history.ts`
- Test: `packages/service/test/history/catalog.test.ts`

Rules, only when `sessions.list` is asked with `nest: true`:
- Active, On hold, Archived and project places leave threads out as rows and add `threads` to their coordinator. Excluding happens in the query, so pages stay full.
- Needs you and Running list threads as rows with `threadOf`.
- A search that matches a thread returns its coordinator, once.
- A thread whose coordinator was deleted is an ordinary row again.
- Without `nest`, results are exactly as before, for older desktops and phones.
- A state change of a thread emits `sessions.changed` for its coordinator too.

- [ ] **Step 1: Write failing tests:** one per rule, with a page limit of 2 and three coordinators to prove pages stay full.
- [ ] **Step 2: Run, expect FAIL:** `pnpm --filter @threadgarden/service test history/catalog`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS,** then `pnpm --filter @threadgarden/service test:perf`.
- [ ] **Step 5: Commit:** `feat(service): list threads under their coordinator`

### Task 11: Prove it with real agents, and document it

**Files:**
- Create: `packages/service/test/real/chat-threads.real.test.ts` (runs only with `test:real`)
- Modify: `docs/architecture.md` (a section after "Experimental Claude and Codex teams")

- [ ] **Step 1: Write the real test:** in a temp repository with a failing test, a Claude coordinator and then a Codex one propose one Claude and one Codex thread. The test approves. It expects both branches to hold a commit with the fix, no permission request to the owner beyond the plan, and one or two report messages in the coordinator.
- [ ] **Step 2: Run:** `pnpm --filter @threadgarden/service test:real chat-threads`. Expected: PASS. It uses a little of both accounts.
- [ ] **Step 3: Document** storage, states, report rules, the stop rules and the Codex sandbox finding in `docs/architecture.md`.
- [ ] **Step 4: Run** `pnpm lint`, `pnpm typecheck`, `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `docs: explain coordinator threads`
