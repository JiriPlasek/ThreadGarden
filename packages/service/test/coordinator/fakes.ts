/** Chats and worktrees for the coordinator's tests: no process and no git, each step can be held up. */
import type { ChatStatus, ChatThread, ThreadPlan } from '@threadgarden/protocol';
import type { Chats } from '../../src/coordinator/coordinator.js';
import type { ThreadRow, ThreadStore } from '../../src/coordinator/store.js';
import type { Origin } from '../../src/coordinator/worktrees.js';
import { ServiceError } from '../../src/errors.js';

export type Changes = NonNullable<ChatThread['changes']>;

export const NONE: Changes = { files: 0, added: 0, removed: 0, uncommitted: false };
export const SOME: Changes = { files: 2, added: 10, removed: 3, uncommitted: false };
const TITLES = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'];

const deferred = () => {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Lets everything that waits for no gate run to its end. */
export const settle = () => new Promise<void>((r) => setImmediate(r));

/** Calls wait at a closed gate, and go on (or fail) as the test says. */
class Gates {
  private readonly closed = new Map<string, ReturnType<typeof deferred>>();
  open(key: string): void {
    this.closed.delete(key);
  }
  close(key: string) {
    const gate = deferred();
    this.closed.set(key, gate);
    return gate;
  }
  async pass(key: string): Promise<void> {
    await this.closed.get(key)?.promise;
  }
}

export class FakeChats implements Chats {
  readonly created: Parameters<Chats['create']>[0][] = [];
  readonly interrupted: string[] = [];
  /** What the chats took, in order. */
  readonly sent: { sessionId: string; text: string }[] = [];
  readonly statuses = new Map<string, ChatStatus>([['lead', 'idle']]);
  readonly folders = new Map([['lead', '/repo/app']]);
  readonly archived = new Set<string>();
  readonly creating = new Gates();
  readonly interrupting = new Gates();
  readonly sending = new Gates();
  /** Runs just before a message is taken. */
  beforeAccept: () => void = () => {};
  private ids = 0;

  async create(p: Parameters<Chats['create']>[0]): Promise<void> {
    this.created.push(p);
    await this.creating.pass(p.sessionId);
    this.statuses.set(p.sessionId, 'working');
  }
  async send(sessionId: string, text: string, wanted: () => boolean): Promise<void> {
    await this.sending.pass(sessionId);
    this.beforeAccept();
    if (!wanted()) throw new ServiceError('WITHDRAWN', 'No longer wanted.');
    this.sent.push({ sessionId, text });
    this.statuses.set(sessionId, 'working');
  }
  sentTo(sessionId: string): string[] {
    return this.sent.filter((m) => m.sessionId === sessionId).map((m) => m.text);
  }
  async interrupt(sessionId: string): Promise<void> {
    this.interrupted.push(sessionId);
    await this.interrupting.pass(sessionId);
    this.statuses.set(sessionId, 'idle');
  }
  status(sessionId: string): ChatStatus | undefined {
    return this.statuses.get(sessionId);
  }
  existing(sessionIds: string[]): string[] {
    return sessionIds.filter((id) => this.statuses.has(id) || this.folders.has(id));
  }
  lastReply(sessionId: string): string {
    return `Reply of ${sessionId}`;
  }
  recent(sessionId: string): Promise<string> {
    return Promise.resolve(`Recent of ${sessionId}`);
  }
  cwd(sessionId: string): string | undefined {
    return this.folders.get(sessionId);
  }
  newId(agent: string): string {
    return `${agent}-${this.ids++}`;
  }
}

export class FakeTrees {
  readonly made: string[] = [];
  readonly making = new Gates();
  readonly measuring = new Gates();
  /** What a branch's worktree changed; `SOME` when not named. */
  readonly changed = new Map<string, Changes>();
  /** The branches whose work the coordinator's folder has. */
  readonly merged = new Set<string>();
  readonly commits: string[] = [];
  measured = 0;
  originError: Error | null = null;
  private readonly failing = new Set<string>();

  failFor(title: string): void {
    this.failing.add(title);
  }
  async origin(): Promise<Origin> {
    if (this.originError) throw this.originError;
    return { repo: '/repo', prefix: 'app', base: 'abc123', dirty: false, copies: [] };
  }
  async create(_o: Origin, title: string) {
    this.made.push(title);
    await this.making.pass(title);
    if (this.failing.has(title)) throw new Error(`No room for ${title}.`);
    // As with git: a taken name gets a number.
    const n = this.made.filter((t) => t === title).length;
    const name = n === 1 ? title : `${title}-${n}`;
    return { dir: `/trees/${name}`, cwd: `/trees/${name}/app`, branch: `threads/${name}` };
  }
  async changes(dir: string): Promise<Changes> {
    const title = dir.replace('/trees/', '');
    this.measured++;
    await this.measuring.pass(title);
    return this.changed.get(title) ?? SOME;
  }
  async landed(_repo: string, branch: string): Promise<boolean> {
    return this.merged.has(branch);
  }
  async commit(_dir: string, branch: string, message: string): Promise<boolean> {
    this.commits.push(`${branch}: ${message}`);
    return true;
  }
}

export const planOf = (n: number): ThreadPlan => ({
  threads: TITLES.slice(0, n).map((title) => ({ title, task: `Do ${title}.`, agent: 'claude' })),
  permissionMode: 'acceptEdits',
});
/** The next `times` updates that `match` fail as on a full disk; never more, so no loop can hang. */
export const failUpdatesOf = (
  store: ThreadStore,
  times: number,
  match: (id: string, p: Partial<ThreadRow>) => boolean,
) => {
  const update = store.update.bind(store);
  store.update = (sessionId, patch) => {
    if (times > 0 && match(sessionId, patch)) {
      times--;
      throw new Error('Disk full.');
    }
    update(sessionId, patch);
  };
};
