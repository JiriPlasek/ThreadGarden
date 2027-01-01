import type { DatabaseSync } from 'node:sqlite';
import { FILE_TABLES } from '../files/store.js';
import { PROCESS_TABLES } from '../processes/store.js';

/** How far ahead of the clock a `sortAt` source may be; later times are ignored (`Db.raiseSortAt`). */
export const SORT_AT_AHEAD_MS = 60_000;

/** Now, in ms, plus `SORT_AT_AHEAD_MS`: source times past it are ignored. */
const CAP = `(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + ${SORT_AT_AHEAD_MS})`;

/**
 * What the sidebar sorts by: each chat's last user message or handoff, raised
 * and never lowered (`Db.raiseSortAt`), with the chat's project copied in so a
 * project's page walks its own index. A table of its own, kept apart from
 * `sessions` (which re-indexing rewrites), and every statement is safe to run
 * again: `ensureSidebarOrder` runs it at each open whatever the step count says.
 *
 * Chats new to it start where their last turn ended, as well as it is known:
 * Threadgarden's own record of it, else their last message (statistics), else
 * their last change. That keeps a chat used recently near the top after the
 * upgrade, with no transcript read again.
 *
 * `sidebar_seen` holds the statistics' last message and the recorded turn end
 * this build last took into account for each chat (`Db.replaceStats`,
 * `Db.setTurnEnded`), so an open can tell what an older build changed since
 * (`SIDEBAR_CATCH_UP`).
 */
const SIDEBAR_ORDER = `
  CREATE TABLE IF NOT EXISTS sidebar_order (
    session_id TEXT PRIMARY KEY,
    project_id TEXT,
    sort_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sidebar_order_at ON sidebar_order (sort_at DESC, session_id);
  CREATE INDEX IF NOT EXISTS sidebar_order_project
    ON sidebar_order (project_id, sort_at DESC, session_id);
  CREATE TABLE IF NOT EXISTS sidebar_seen (
    session_id TEXT PRIMARY KEY,
    stats_at INTEGER,
    turn_at INTEGER
  );
  INSERT INTO sidebar_order (session_id, project_id, sort_at)
    SELECT s.session_id, s.project_id, MAX(
      COALESCE(CASE WHEN st.last_at <= ${CAP} THEN st.last_at END, MIN(s.last_modified, ${CAP})),
      COALESCE(CASE WHEN t.last_turn_ended_at <= ${CAP} THEN t.last_turn_ended_at END, 0))
    FROM sessions s
    LEFT JOIN stats_sessions st ON st.session_id = s.session_id
    LEFT JOIN turn_state t ON t.session_id = s.session_id
    WHERE NOT EXISTS (SELECT 1 FROM sidebar_order o WHERE o.session_id = s.session_id);
  INSERT OR IGNORE INTO sidebar_seen (session_id, stats_at, turn_at)
    SELECT s.session_id, st.last_at, t.last_turn_ended_at
    FROM sessions s
    LEFT JOIN stats_sessions st ON st.session_id = s.session_id
    LEFT JOIN turn_state t ON t.session_id = s.session_id;
`;

const AGENT_PAIRS = `
  CREATE TABLE IF NOT EXISTS agent_pairs (
    session_id TEXT PRIMARY KEY,
    peer_id TEXT NOT NULL UNIQUE,
    active_id TEXT NOT NULL,
    first_id TEXT NOT NULL,
    sync_cursor TEXT,
    pending INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    effort TEXT
  );
`;

/**
 * Chats started without a first message (`chat.create` with empty text): no
 * process has written a transcript yet, so they start, never resume, and the
 * sync keeps their rows. The model and effort they were started with.
 */
const CHATS_WAITING = `
  CREATE TABLE IF NOT EXISTS chats_waiting (
    session_id TEXT PRIMARY KEY,
    model TEXT,
    effort TEXT
  );
`;

/**
 * Coordinator threads (`ThreadStore`): each thread's row, the coordinators held
 * from automatic messages, and the reports not sent yet. A report's id is never
 * reused, so taking a sent one again takes nothing.
 */
const THREAD_TABLES = `
  CREATE TABLE IF NOT EXISTS chat_threads (
    session_id TEXT PRIMARY KEY,
    coordinator_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    task TEXT NOT NULL,
    agent TEXT NOT NULL,
    effort TEXT,
    permission_mode TEXT NOT NULL,
    state TEXT NOT NULL,
    branch TEXT NOT NULL,
    base TEXT NOT NULL,
    repo TEXT NOT NULL,
    dir TEXT NOT NULL,
    cwd TEXT NOT NULL,
    project_id TEXT NOT NULL,
    worktree TEXT NOT NULL,
    archive_branch TEXT,
    messages_left INTEGER NOT NULL,
    owner_stopped INTEGER NOT NULL,
    error TEXT,
    next_message TEXT,
    turn_by TEXT
  );
  CREATE INDEX IF NOT EXISTS chat_threads_coordinator ON chat_threads (coordinator_id, position);
  CREATE TABLE IF NOT EXISTS chat_thread_holds (
    coordinator_id TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS chat_thread_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coordinator_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    wake INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_thread_reports_coordinator
    ON chat_thread_reports (coordinator_id, id);
`;

/** An old thread keeps the default effort, including when it is still queued. */
const ensureThreadColumns = (db: DatabaseSync): void => {
  const columns = db.prepare("PRAGMA table_info('chat_threads')").all();
  // Another build may have counted the step that creates the table (see `ensured`).
  if (!columns.length) return;
  if (!columns.some((c) => c.name === 'archive_branch'))
    db.exec('ALTER TABLE chat_threads ADD COLUMN archive_branch TEXT');
  if (!columns.some((c) => c.name === 'effort'))
    db.exec('ALTER TABLE chat_threads ADD COLUMN effort TEXT');
};

const EXTERNAL_ARCHIVES = `
  CREATE TABLE IF NOT EXISTS external_archives (
    session_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    activity_at INTEGER NOT NULL
  );
  `;

/** Which chat continued which with the other agent (`chat.continue`); safe to run again. */
const CHAT_CONTINUATIONS = `
  CREATE TABLE IF NOT EXISTS chat_continuations (
    session_id TEXT PRIMARY KEY,
    source_session_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_continuations_source ON chat_continuations (source_session_id, at);
`;

/**
 * Automatic chat names: the last time each chat was checked for a better name,
 * with the user message it was checked at and how many user messages it had
 * then (`chat/titles.ts`), so the next check waits for enough new messages.
 */
const TITLE_CHECKS = `
  CREATE TABLE IF NOT EXISTS title_checks (
    session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_count INTEGER NOT NULL,
    checked_at INTEGER NOT NULL
  );
  `;

/**
 * Automatic chat names: a counter raised whenever a chat's `meta` row is
 * written or its custom title changes, so a name generated in the background
 * is dropped when the user renamed the chat meanwhile (`chat/titles.ts`).
 */
const TITLE_REVISIONS = `
  CREATE TABLE IF NOT EXISTS title_revisions (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS title_revision_insert AFTER INSERT ON meta BEGIN
    INSERT INTO title_revisions VALUES (NEW.session_id, 1)
    ON CONFLICT(session_id) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS title_revision_update AFTER UPDATE OF custom_title ON meta BEGIN
    INSERT INTO title_revisions VALUES (NEW.session_id, 1)
    ON CONFLICT(session_id) DO UPDATE SET revision = revision + 1;
  END;
  `;

/**
 * Automatic chat names: how many attempts in a row failed (a malformed
 * answer, a timeout, a provider error) and when the next may run, so a chat
 * whose naming keeps failing doesn't pay for a call at every turn end
 * (`chat/titles.ts`). A success removes the row.
 */
const TITLE_FAILURES = `
  CREATE TABLE IF NOT EXISTS title_failures (
    session_id TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    retry_at INTEGER NOT NULL
  );
  `;

/**
 * Analytics by topic (`chat/topics.ts`). `topic_sorting`: one row, the switch
 * (off until the user turns it on; apart from the settings a paired device may
 * change) and the failed calls in a row, so a restart neither forgets a wait
 * nor starts over. `chat_topics`: each chat's topic in the set of `version`;
 * without a topic, how many answers about it were unusable and when to ask again.
 */
const CHAT_TOPICS = `
  CREATE TABLE IF NOT EXISTS topic_sorting (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    reason TEXT
  );
  CREATE TABLE IF NOT EXISTS chat_topics (
    session_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    topic TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
`;

/**
 * Each session's token total (input, output, cache reads and writes) on its
 * `stats_sessions` row, so a chat list joins one row per chat instead of
 * summing its `stats_days`. SQLite has no `ADD COLUMN IF NOT EXISTS`, so this
 * checks first; it also runs at every open (`openDb`): a database whose
 * `user_version` counted another branch's step at this index still gets the
 * column, and one that already has it is left alone. Existing statistics are
 * summed once, when the column is added: in the same savepoint, so a crash
 * between the two never leaves the column there with its totals unfilled (a
 * savepoint, unlike BEGIN, also nests inside `migrate`'s transaction).
 */
export const ensureStatsTotals = (db: DatabaseSync): void => {
  const columns = db.prepare("PRAGMA table_info('stats_sessions')").all();
  if (columns.length === 0 || columns.some((c) => c.name === 'total_tokens')) return;
  db.exec('SAVEPOINT stats_totals');
  try {
    db.exec(`
      ALTER TABLE stats_sessions ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;
      UPDATE stats_sessions SET total_tokens = COALESCE((
        SELECT SUM(d.input_tokens + d.output_tokens + d.cache_read_tokens + d.cache_creation_tokens)
        FROM stats_days d WHERE d.session_id = stats_sessions.session_id), 0);
    `);
    db.exec('RELEASE stats_totals');
  } catch (e) {
    db.exec('ROLLBACK TO stats_totals');
    db.exec('RELEASE stats_totals');
    throw e;
  }
};

/**
 * Tokens of every reply of a chat, its subagents' included.
 *
 * `stats_replies`: each API reply by its message id, so a reply met in two
 * reads (or in two transcripts of the chat) counts once, and one a later read
 * no longer gives (it came before a compaction) stays. `stats_days` has their
 * sums. `stats_subagents`: the state (`revision`) each subagent transcript was
 * last read in, so an unchanged one is not read again; the row with the agent
 * id `''` is the main conversation's first message then (a compaction changes it).
 *
 * The 1-hour cache writes get a column of their own (they cost more). Triggers
 * keep their sum in `stats_all_days`, not `Db.sumDays`: an older Threadgarden
 * run on this database rewrites `stats_days` without knowing the column, and
 * the sum must lose those rows' share then too.
 *
 * Run as a step and at every open, for the reason given at `ensured`.
 */
export const ensureReplyStats = (db: DatabaseSync): void => {
  for (const table of ['stats_days', 'stats_all_days']) {
    const columns = db.prepare(`PRAGMA table_info('${table}')`).all();
    if (columns.length === 0) return;
    if (columns.some((c) => c.name === 'cache_creation_1h_tokens')) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN cache_creation_1h_tokens INTEGER NOT NULL DEFAULT 0`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS stats_replies (
      session_id TEXT NOT NULL,
      reply_id TEXT NOT NULL,
      day TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      cache_creation_1h_tokens INTEGER NOT NULL,
      PRIMARY KEY (session_id, reply_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS stats_subagents (
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, agent_id)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS stats_days_1h_insert AFTER INSERT ON stats_days
    WHEN NEW.cache_creation_1h_tokens <> 0 BEGIN
      INSERT INTO stats_all_days (day, model, cache_creation_1h_tokens)
      VALUES (NEW.day, NEW.model, NEW.cache_creation_1h_tokens)
      ON CONFLICT(day, model) DO UPDATE SET
        cache_creation_1h_tokens = cache_creation_1h_tokens + excluded.cache_creation_1h_tokens;
    END;
    CREATE TRIGGER IF NOT EXISTS stats_days_1h_delete AFTER DELETE ON stats_days
    WHEN OLD.cache_creation_1h_tokens <> 0 BEGIN
      UPDATE stats_all_days
      SET cache_creation_1h_tokens = cache_creation_1h_tokens - OLD.cache_creation_1h_tokens
      WHERE day = OLD.day AND model = OLD.model;
    END;
  `);
};

/**
 * Moving a chat: the imports this machine committed, so a commit asked again
 * after a lost answer and a restart is answered as committed (`MoveImports`).
 * Rows go after an hour (`MOVE_RECENT_MS`).
 */
const MOVE_COMMITS = `
  CREATE TABLE IF NOT EXISTS move_commits (
    import_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
`;

/**
 * Chats a usage limit cut off, until they are answered again: the reset each
 * waits for and the scheduled send that continues it (`AutoResumes`).
 */
const AUTO_RESUMES = `
  CREATE TABLE IF NOT EXISTS auto_resumes (
    session_id TEXT PRIMARY KEY,
    cut_at INTEGER NOT NULL,
    reset_at INTEGER,
    after_reset INTEGER,
    wanted INTEGER NOT NULL DEFAULT 1,
    send_id TEXT
  );
`;

/**
 * The wake-ups and scheduled prompts of chats' processes, so a loop goes on
 * after a restart (`Loops`). `id` is the job's, or `wake` for the one wake-up.
 */
const CHAT_LOOPS = `
  CREATE TABLE IF NOT EXISTS chat_loops (
    session_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cron TEXT,
    due_at INTEGER NOT NULL,
    durable INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    cut INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, id)
  );
`;

/**
 * Scheduled prompts that ended with their chat's process: Claude Code gives them
 * back to the chat's next one, where they may not run (`Loops.mayRun`), until `until`.
 */
const ENDED_JOBS = `
  CREATE TABLE IF NOT EXISTS ended_jobs (
    session_id TEXT NOT NULL,
    id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    until INTEGER NOT NULL,
    PRIMARY KEY (session_id, id)
  );
`;

/**
 * This machine's load over its last 24 hours, a row a minute in whole percent
 * (`MachineHistoryRecorder`). `minute` is counted from the epoch; `cpu` and
 * `disk` are null when they weren't known.
 */
const MACHINE_HISTORY = `
  CREATE TABLE IF NOT EXISTS machine_history (
    minute INTEGER PRIMARY KEY,
    ram INTEGER NOT NULL,
    cpu INTEGER,
    disk INTEGER
  );
`;

/**
 * Ordered, append-only schema steps. `PRAGMA user_version` records how many
 * have run; every statement is also `IF NOT EXISTS` (a function step checks
 * first), so re-running is harmless.
 */
const steps: (string | ((db: DatabaseSync) => void))[] = [
  `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    cwd TEXT,
    sdk_title TEXT,
    summary TEXT,
    first_prompt TEXT,
    git_branch TEXT,
    created_at INTEGER,
    last_modified INTEGER NOT NULL,
    file_size INTEGER,
    indexed_modified INTEGER,
    indexed_size INTEGER
  );
  CREATE INDEX IF NOT EXISTS sessions_project ON sessions (project_id, last_modified DESC);
  CREATE INDEX IF NOT EXISTS sessions_modified ON sessions (last_modified DESC, session_id);
  CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    display_name TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    session_id UNINDEXED,
    text,
    tokenize='trigram'
  );
  CREATE TABLE IF NOT EXISTS meta (
    session_id TEXT PRIMARY KEY,
    custom_title TEXT,
    pinned INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS drafts (
    key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS live_sessions (
    session_id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    started_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ui_state (key TEXT PRIMARY KEY, json TEXT NOT NULL);
  `,
  // Current FTS generation per session (see Db full-text section).
  `CREATE TABLE IF NOT EXISTS fts_gen (session_id TEXT PRIMARY KEY, gen INTEGER NOT NULL);`,
  // v1.1 "Your turn": when Threadgarden last saw each chat and when its last turn ended.
  `CREATE TABLE IF NOT EXISTS turn_state (
    session_id TEXT PRIMARY KEY,
    last_seen_at INTEGER,
    last_turn_ended_at INTEGER
  );`,
  // v1.1: "Notify when a chat finishes" starts as the user's existing
  // notifications choice (someone who silenced Threadgarden stays silenced). Once, on
  // upgrade: from then on the two settings are independent. Only a boolean is
  // copied, since an invalid stored value would void every setting.
  `INSERT OR IGNORE INTO settings (key, json)
     SELECT 'notifyOnFinish', json FROM settings
     WHERE key = 'notifications' AND json IN ('true', 'false');`,
  // v1.2 buckets: a chat is 'active' (no row, or the default), 'onHold' or
  // 'archived'; Threadgarden's own metadata. `back_at` is set (to the hold's end)
  // when a hold ran out, until the user has seen the chat.
  `
  CREATE TABLE IF NOT EXISTS chat_buckets (
    session_id TEXT PRIMARY KEY,
    bucket TEXT NOT NULL DEFAULT 'active',
    hold_until INTEGER,
    hold_note TEXT,
    back_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS chat_buckets_bucket ON chat_buckets (bucket);
  CREATE INDEX IF NOT EXISTS chat_buckets_hold ON chat_buckets (hold_until) WHERE bucket = 'onHold';
  CREATE INDEX IF NOT EXISTS chat_buckets_back ON chat_buckets (back_at) WHERE back_at IS NOT NULL;
  `,
  // v1.2 C1 chat titles: Threadgarden's own names for chats it runs, apart from the
  // user's custom title (`meta.custom_title`). `auto_title` is the provisional
  // title from the first message, `generated_title` the small model's.
  `
  CREATE TABLE IF NOT EXISTS chat_titles (
    session_id TEXT PRIMARY KEY,
    auto_title TEXT,
    generated_title TEXT
  );
  `,
  // v1.3 B usage and scheduled sends. `usage_limits`: the account's latest
  // plan usage per window (and the account row), as JSON, so it survives
  // restarts. `scheduled_sends`: messages Threadgarden sends to a chat later
  // (`state` pending / sending / failed; sent and cancelled ones are deleted).
  `
  CREATE TABLE IF NOT EXISTS usage_limits (
    key TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    observed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scheduled_sends (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    text TEXT NOT NULL,
    images TEXT,
    send_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    after_reset INTEGER NOT NULL DEFAULT 0,
    rescheduled INTEGER NOT NULL DEFAULT 0,
    late INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS scheduled_sends_due ON scheduled_sends (state, send_at);
  CREATE INDEX IF NOT EXISTS scheduled_sends_session ON scheduled_sends (session_id);
  `,
  // v1.3 C analytics: per-session statistics the indexer extracts from the
  // SDK's messages (`history/stats.ts`), replaced whenever the session is
  // indexed again. `stats_sessions` marks a session done at `version` and
  // holds its totals; days are local calendar days (`YYYY-MM-DD`). The
  // `stats_all_*` tables are the same figures summed over every session,
  // kept up to date with them, so the all-projects view never scans per
  // session.
  `
  CREATE TABLE IF NOT EXISTS stats_sessions (
    session_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    first_at INTEGER,
    last_at INTEGER,
    first_day TEXT,
    last_day TEXT,
    messages INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS stats_sessions_first_day ON stats_sessions (first_day);
  CREATE TABLE IF NOT EXISTS stats_all_days (
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, model)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stats_all_hours (
    day TEXT NOT NULL,
    hour INTEGER NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, hour)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stats_all_tools (
    day TEXT NOT NULL,
    tool TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stats_all_agents (
    day TEXT NOT NULL,
    agent_type TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent_type)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stats_days (
    session_id TEXT NOT NULL,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    user_messages INTEGER NOT NULL DEFAULT 0,
    assistant_messages INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, model, session_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS stats_days_session ON stats_days (session_id);
  CREATE TABLE IF NOT EXISTS stats_hours (
    session_id TEXT NOT NULL,
    day TEXT NOT NULL,
    hour INTEGER NOT NULL,
    messages INTEGER NOT NULL,
    PRIMARY KEY (day, hour, session_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS stats_hours_session ON stats_hours (session_id);
  CREATE TABLE IF NOT EXISTS stats_tools (
    session_id TEXT NOT NULL,
    day TEXT NOT NULL,
    tool TEXT NOT NULL,
    calls INTEGER NOT NULL,
    PRIMARY KEY (day, tool, session_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS stats_tools_session ON stats_tools (session_id);
  CREATE TABLE IF NOT EXISTS stats_agents (
    session_id TEXT NOT NULL,
    day TEXT NOT NULL,
    agent_type TEXT NOT NULL,
    calls INTEGER NOT NULL,
    PRIMARY KEY (day, agent_type, session_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS stats_agents_session ON stats_agents (session_id);
  `,
  // remote machines: paired devices
  `
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen INTEGER
  );
  `,
  // remote machines: machines this one connects to
  // (`device_id`: this machine's device on it, so removing can revoke it there)
  `
  CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    port INTEGER NOT NULL,
    cert_pem TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    device_id TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
  );
  `,
  // v1.4 power: each paired machine's switch configuration (JSON of PowerConfig); passwords stay in memory.
  `
    CREATE TABLE IF NOT EXISTS machine_power (machine_id TEXT PRIMARY KEY, config TEXT NOT NULL)
  `,
  // move a chat: Threadgarden's own Agent SDK session store (`move/store.ts`).
  // `store_entries`: transcript entries per session and `subpath` ('' = the main
  // transcript) in `seq` order, deduplicated by `uuid`. `moved_chats`: chats
  // that live here ('here') or went to another machine ('away'), and the peer.
  `
  CREATE TABLE IF NOT EXISTS store_entries (
    session_id TEXT NOT NULL,
    subpath TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    uuid TEXT,
    entry TEXT NOT NULL,
    PRIMARY KEY (session_id, subpath, seq)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS store_entries_uuid
    ON store_entries (session_id, subpath, uuid) WHERE uuid IS NOT NULL;
  CREATE TABLE IF NOT EXISTS moved_chats (
    session_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('here', 'away')),
    cwd TEXT,
    peer_machine_id TEXT,
    peer_name TEXT,
    at INTEGER NOT NULL
  );
  `,
  // move a chat: when a chat last came here (its commit). `moved_chats.at`
  // follows its activity; this tells "it came back since the move began" from
  // "it went on here". A table of its own: every step must be safe to run again.
  `
  CREATE TABLE IF NOT EXISTS moved_chat_arrivals (
    session_id TEXT PRIMARY KEY,
    came_at INTEGER NOT NULL
  );
  `,
  // a machine that is away: the ids of messages this machine accepted (`chat.send`
  // with a `messageId`), so a client that retries after a lost answer sends once.
  `
  CREATE TABLE IF NOT EXISTS received_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS received_messages_at ON received_messages (at);
  `,
  // a machine that is away: what the desktop keeps of each paired machine's lists
  // and last messages, so they can be read while it is off.
  `
  CREATE TABLE IF NOT EXISTS machine_copies (
    machine_id TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    copied_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_copies (
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    json TEXT NOT NULL,
    last_activity INTEGER,
    copied_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id)
  );
  `,
  // a machine that is away: messages written for a machine this desktop is not
  // connected to, waiting here until it accepts them (`away/queue.ts`). `payload`
  // is what the machine is sent; the row's `id` is the message's id there. `seq`
  // is the order they were written in, whatever the clock did meanwhile.
  `
  CREATE TABLE IF NOT EXISTS away_queue (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS away_queue_machine ON away_queue (machine_id, seq);
  `,
  // the context window's size as a run of the chat last reported it (`chat:<id>`),
  // and per API model (`model:<id>`): the header's context bar for a chat no
  // process runs, whose history gives the tokens but not the window.
  `
  CREATE TABLE IF NOT EXISTS context_windows (
    key TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL
  );
  `,
  // Let my phone connect: one row, apart from the settings a paired device may change.
  // context_windows again: a development build of the phone branch ran this table
  // as the step before, so a database from it has phone_access but not that one.
  `
  CREATE TABLE IF NOT EXISTS phone_access (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS context_windows (
    key TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL
  );
  `,
  // the `[Image #N]` number of each image a message was sent with (JSON array, in
  // the message's image order), by the message's uuid: the transcript keeps the
  // images but not which tag each one is (the SDK drops the CLI's own numbers).
  `
  CREATE TABLE IF NOT EXISTS sent_images (
    uuid TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    numbers TEXT NOT NULL
  );
  `,
  // a draft's images (JSON array of `ImageRef`, each with its tag's number), by
  // the draft's key, so they outlive a restart as its text in `drafts` does.
  `
  CREATE TABLE IF NOT EXISTS draft_images (
    key TEXT PRIMARY KEY,
    images TEXT NOT NULL
  );
  `,
  // The last permission mode of each chat survives ending it and service restarts.
  `
  CREATE TABLE IF NOT EXISTS chat_permissions (
    session_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL
  );
  `,
  // The state a pid-less background session was archived in (see `ensured`).
  EXTERNAL_ARCHIVES,
  // Each chat's token total, for the chat lists (`ensureStatsTotals`).
  ensureStatsTotals,
  // What the sidebar sorts by (`Db.raiseSortAt`); `ensureSidebarOrder` runs it at every open too.
  SIDEBAR_ORDER,
  // Automatic chat names: when each chat was last checked (see `ensured`).
  TITLE_CHECKS,
  // Automatic chat names: each chat's title revision (see `ensured`).
  TITLE_REVISIONS,
  // Automatic chat names: failed attempts and when to try again (see `ensured`).
  TITLE_FAILURES,
  // Links between a chat and the one continuing it with the other agent (see `ensured`).
  CHAT_CONTINUATIONS,
  // Moving a chat: the imports committed here (see `ensured`).
  MOVE_COMMITS,
  // A paired machine's addresses after the first (`ensureMachineAddresses`; also run at every open).
  ensureMachineAddresses,
  // Files in a chat: each chat's start commit and its files' baselines (see `ensured`).
  FILE_TABLES,
  // Processes: saved commands and kept runs (see `ensured`).
  PROCESS_TABLES,
  // Tokens of every reply, subagents' included (`ensureReplyStats`; also run at every open).
  ensureReplyStats,
  // Analytics by topic: the switch and each chat's topic (see `ensured`).
  CHAT_TOPICS,
  // Continuing chats after a usage limit (see `ensured`).
  AUTO_RESUMES,
  // Loops that outlive a restart (see `ensured`).
  CHAT_LOOPS,
  ENDED_JOBS,
  AGENT_PAIRS,
  // Chats started without a first message (see `ensured`).
  CHATS_WAITING,
  // The machine's own record of its last 24 hours (see `ensured`).
  MACHINE_HISTORY,
  // Coordinator threads (see `ensured`).
  THREAD_TABLES,
  ensureThreadColumns,
];

/**
 * Tables re-created (when missing) on every full migration. Steps are counted,
 * so when two branches each append one at the same index, a database migrated by
 * one build already has that `user_version` and the other build's step never
 * runs. A table the service reads on every poll must not depend on that.
 */
const ensured: string[] = [
  EXTERNAL_ARCHIVES,
  TITLE_CHECKS,
  TITLE_REVISIONS,
  TITLE_FAILURES,
  CHAT_CONTINUATIONS,
  MOVE_COMMITS,
  FILE_TABLES,
  PROCESS_TABLES,
  CHAT_TOPICS,
  AUTO_RESUMES,
  CHAT_LOOPS,
  ENDED_JOBS,
  AGENT_PAIRS,
  CHATS_WAITING,
  MACHINE_HISTORY,
  THREAD_TABLES,
];

/** Runs the steps not run yet; `upTo` stops early (tests build older schemas with it). */
export const migrate = (db: DatabaseSync, upTo = steps.length): void => {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  let version = row?.user_version ?? 0;
  while (version < Math.min(upTo, steps.length)) {
    db.exec('BEGIN');
    try {
      const step = steps[version]!;
      if (typeof step === 'string') db.exec(step);
      else step(db);
      version++;
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  if (upTo >= steps.length) {
    for (const sql of ensured) db.exec(sql);
    ensureThreadColumns(db);
  }
};

/**
 * What an older Threadgarden, run on this database since, left behind (once
 * per change: `sidebar_seen` then matches again):
 * - rows of chats it deleted, which would keep their project ranked (rows
 *   without a project are chats not indexed yet: kept);
 * - chats it read again: their statistics are marked out of date, so the
 *   backfill reads them with this build's rules (`Db.replaceStats`: the last
 *   user message, the reply that ended a turn not running);
 * - turn ends it recorded: Threadgarden's own clock, a handoff as they come.
 * Times past the clock are never taken, so nothing climbs again at each start.
 */
const SIDEBAR_CATCH_UP = `
  DELETE FROM sidebar_order WHERE project_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = sidebar_order.session_id);
  DELETE FROM sidebar_seen
    WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = sidebar_seen.session_id)
      AND NOT EXISTS (SELECT 1 FROM turn_state t WHERE t.session_id = sidebar_seen.session_id);
  UPDATE stats_sessions SET version = 0 WHERE session_id IN (
    SELECT st.session_id FROM stats_sessions st
    JOIN sidebar_seen v ON v.session_id = st.session_id
    WHERE st.last_at IS NOT v.stats_at);
  UPDATE sidebar_order SET sort_at = t.last_turn_ended_at
    FROM turn_state t JOIN sidebar_seen v ON v.session_id = t.session_id
    WHERE t.session_id = sidebar_order.session_id
      AND t.last_turn_ended_at IS NOT v.turn_at
      AND t.last_turn_ended_at <= ${CAP}
      AND t.last_turn_ended_at > sidebar_order.sort_at;
  UPDATE sidebar_seen SET turn_at = t.last_turn_ended_at
    FROM turn_state t
    WHERE t.session_id = sidebar_seen.session_id AND t.last_turn_ended_at IS NOT sidebar_seen.turn_at;
`;

/**
 * Makes sure `sidebar_order` exists and has a row for every chat, whatever
 * `user_version` says: another branch's step may have taken this one's number
 * (both run at most once per database), or an older Threadgarden may have
 * indexed chats since. Then catches up with what an older Threadgarden did
 * meanwhile (`SIDEBAR_CATCH_UP`). A few milliseconds at 10,000 chats.
 */
export const ensureSidebarOrder = (db: DatabaseSync): void => {
  db.exec(SIDEBAR_ORDER);
  db.exec(SIDEBAR_CATCH_UP);
};

/**
 * Adds the column holding a paired machine's addresses after the first (a JSON
 * list), when it is missing. Run as a step and at every open, for the reason
 * given at `ensured`.
 */
export function ensureMachineAddresses(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info('machines')").all();
  if (columns.length === 0 || columns.some((c) => c.name === 'extra_addresses')) return;
  db.exec("ALTER TABLE machines ADD COLUMN extra_addresses TEXT NOT NULL DEFAULT '[]'");
}
