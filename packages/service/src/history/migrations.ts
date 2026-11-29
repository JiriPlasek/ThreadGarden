import type { DatabaseSync } from 'node:sqlite';

/**
 * What the sidebar sorts by: each chat's last user message or handoff, raised
 * and never lowered (`Db.raiseSortAt`), with the chat's project copied in so a
 * project's page walks its own index. A table of its own, kept apart from
 * `sessions` (which re-indexing rewrites), and every statement is safe to run
 * again: `ensureSidebarOrder` runs it at each open whatever the step count says.
 *
 * Chats already indexed start where their last turn ended, as well as it is
 * known: Threadgarden's own record of it, else their last message (statistics),
 * else their last change. That keeps a chat used recently near the top after the
 * upgrade, with no transcript read again.
 */
/** Now, in ms, plus the minute `Db.raiseSortAt` allows ahead of the clock (`SORT_AT_AHEAD_MS`). */
const CAP = `(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + 60000)`;

const SIDEBAR_ORDER = `
  CREATE TABLE IF NOT EXISTS sidebar_order (
    session_id TEXT PRIMARY KEY,
    project_id TEXT,
    sort_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sidebar_order_at ON sidebar_order (sort_at DESC, session_id);
  CREATE INDEX IF NOT EXISTS sidebar_order_project
    ON sidebar_order (project_id, sort_at DESC, session_id);
  INSERT INTO sidebar_order (session_id, project_id, sort_at)
    SELECT s.session_id, s.project_id,
      MIN(MAX(COALESCE(st.last_at, s.last_modified), COALESCE(t.last_turn_ended_at, 0)), ${CAP})
    FROM sessions s
    LEFT JOIN stats_sessions st ON st.session_id = s.session_id
    LEFT JOIN turn_state t ON t.session_id = s.session_id
    WHERE NOT EXISTS (SELECT 1 FROM sidebar_order o WHERE o.session_id = s.session_id);
`;

/**
 * Ordered, append-only schema steps. `PRAGMA user_version` records how many
 * have run; every statement is also `IF NOT EXISTS`, so re-running is harmless.
 */
const steps: string[] = [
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
  // What the sidebar sorts by (`Db.raiseSortAt`); `ensureSidebarOrder` runs it at every open too.
  SIDEBAR_ORDER,
];

/** Runs the steps not run yet; `upTo` stops early (tests build older schemas with it). */
export const migrate = (db: DatabaseSync, upTo = steps.length): void => {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  let version = row?.user_version ?? 0;
  while (version < Math.min(upTo, steps.length)) {
    db.exec('BEGIN');
    try {
      db.exec(steps[version] as string);
      version++;
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
};

/**
 * What an older Threadgarden, run on this database since, left behind: rows of
 * chats it deleted (they would keep their project ranked), and chats it
 * continued, whose last message (statistics) or turn end it recorded but not
 * here. Rows without a project are chats not indexed yet: kept.
 */
const SIDEBAR_CATCH_UP = `
  DELETE FROM sidebar_order WHERE project_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = sidebar_order.session_id);
  UPDATE sidebar_order SET sort_at = MIN(st.last_at, ${CAP})
    FROM stats_sessions st
    WHERE st.session_id = sidebar_order.session_id AND MIN(st.last_at, ${CAP}) > sidebar_order.sort_at;
  UPDATE sidebar_order SET sort_at = MIN(t.last_turn_ended_at, ${CAP})
    FROM turn_state t
    WHERE t.session_id = sidebar_order.session_id
      AND MIN(t.last_turn_ended_at, ${CAP}) > sidebar_order.sort_at;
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
