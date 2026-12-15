/**
 * v1.3 analytics (design §4): `analytics.get`, aggregated in SQL over the
 * per-session statistics the indexer stores (`history/stats.ts`). Ranges
 * end today and are made of local calendar days; "all time" starts at the
 * first day with a message or a reply's tokens and, past 120 days, is bucketed by week.
 */
import type {
  Analytics,
  AnalyticsChat,
  AnalyticsRange,
  AnalyticsTopics,
} from '@threadgarden/protocol';
import { analyticsDetails, RANK_LIMIT } from './analytics-details.js';
import { topicName, TOPICS_VERSION, type TopicsSnapshot } from '../chat/topics.js';
import { isCodexSession } from '../sdk/providers.js';
import { baseName, titleFor, UNTITLED_TITLE } from './catalog.js';
import type { Db } from './db.js';
import { costOf } from './prices.js';
import { localDay, STATS_VERSION } from './stats.js';

const RANGE_DAYS: Record<Exclude<AnalyticsRange, 'all'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};
/** "All time" longer than this is shown per week. */
export const MAX_DAY_BUCKETS = 120;
/** Models shown as their own series; the rest are folded into `Other`. */
export const MAX_MODELS = 4;
export const OTHER_MODEL = 'Other';
const TOP = 10;
const TOPICS = 20;

/** What analytics needs of a chat: the title and project the app shows. */
export type ChatTitle = {
  sessionId: string;
  title: string;
  projectId: string;
  projectName: string;
};

export type AnalyticsQuery = {
  range: AnalyticsRange;
  projectId?: string | undefined;
  detailed?: boolean | undefined;
  /** The current time; "today" is its local day. */
  now: number;
  /**
   * The indexed chats with their titles: the catalog's cached corpus (the
   * service), so titles are not read and chosen again per request. Default:
   * read from the database.
   */
  chats?: () => readonly ChatTitle[];
  /** The sorting of chats into topics, when this service has it. */
  topics?: TopicsSnapshot | undefined;
};

/** Chat lookups by id, built once per corpus (the catalog keeps one until it changes). */
const indexes = new WeakMap<readonly ChatTitle[], Map<string, ChatTitle>>();
const chatIndex = (chats: readonly ChatTitle[]): Map<string, ChatTitle> => {
  let index = indexes.get(chats);
  if (!index) {
    index = new Map(chats.map((c) => [c.sessionId, c]));
    indexes.set(chats, index);
  }
  return index;
};

const chatsFromDb = (db: Db, ids?: string[]): ChatTitle[] =>
  (ids?.length === 0
    ? []
    : db.listSessions(ids ? { ids } : {}, 1_000_000, undefined, { tokens: false }).items
  ).map((r) => ({
    sessionId: r.sessionId,
    title: titleFor(r),
    projectId: r.projectId,
    projectName: baseName(r.cwd ?? r.projectId),
  }));

type Row = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0)) || 0;

/** A row's summed token columns, as `costOf` takes them. */
const countsOf = (r: Row) => ({
  input: num(r.input),
  output: num(r.output),
  cacheRead: num(r.cache_read),
  cacheCreation: num(r.cache_creation),
  cacheCreation1h: num(r.cache_creation_1h),
});
const tokensOf = (c: {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}): number => c.input + c.output + c.cacheRead + c.cacheCreation;

/**
 * The primary keys start with the calendar day. Stream one day's rows at a
 * time, avoiding a separate SQLite-to-JS object allocation for each message
 * category or tool. No transcript or prompt is read to build the breakdown.
 */
const readChatUsage = (db: Db, where: string, params: string[]): Map<string, AnalyticsChat> => {
  const chats = new Map<string, AnalyticsChat>();
  const days = db.raw.prepare(
    `SELECT json_group_array(json_array(
       d.session_id, d.model, d.user_messages, d.assistant_messages, d.input_tokens,
       d.output_tokens, d.cache_read_tokens, d.cache_creation_tokens, d.cache_creation_1h_tokens,
       CASE WHEN s.last_day = d.day THEN s.last_at END)) AS entries
     FROM stats_days d JOIN stats_sessions s ON s.session_id = d.session_id
     WHERE ${where} GROUP BY d.day`,
  );
  for (const day of days.iterate(...params)) {
    const active = new Set<string>();
    const entries = JSON.parse(day.entries as string) as [
      string,
      string,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number | null,
    ][];
    for (const [
      id,
      model,
      users,
      assistants,
      input,
      output,
      cacheRead,
      cacheCreation,
      cacheCreation1h,
      lastAt,
    ] of entries) {
      const counts = { input, output, cacheRead, cacheCreation, cacheCreation1h };
      const tokens = tokensOf(counts);
      if (!users && !assistants && !tokens) continue;
      let c = chats.get(id);
      if (!c) {
        c = {
          sessionId: id,
          runtime: isCodexSession(id) ? 'codex' : 'claude',
          // Filled from the same catalog as the project and title charts below.
          title: '',
          projectId: '',
          projectName: '',
          messages: 0,
          userMessages: 0,
          assistantMessages: 0,
          activeDays: 0,
          lastAt: null,
          toolCalls: 0,
          tokens: 0,
          outputTokens: 0,
          costUsd: null,
        };
        chats.set(id, c);
      }
      if (users + assistants > 0) {
        if (!active.has(id)) c.activeDays++;
        active.add(id);
        if (lastAt !== null) c.lastAt = lastAt;
        c.userMessages += users;
        c.assistantMessages += assistants;
        c.messages += users + assistants;
      }
      c.tokens += tokens;
      c.outputTokens += output;
      if (tokens) {
        const cost = costOf(model, counts);
        if (cost !== undefined) c.costUsd = (c.costUsd ?? 0) + cost;
      }
    }
  }

  const tools = db.raw.prepare(
    `SELECT json_group_array(json_array(d.session_id, d.tool, d.calls)) AS entries
     FROM stats_tools d WHERE ${where} GROUP BY d.day`,
  );
  const perTool = new Map<string, Map<string, number>>();
  for (const day of tools.iterate(...params)) {
    const entries = JSON.parse(day.entries as string) as [string, string, number][];
    for (const [id, name, n] of entries) {
      const c = chats.get(id);
      if (!c) continue;
      let totals = perTool.get(name);
      if (!totals) perTool.set(name, (totals = new Map()));
      const calls = (totals.get(id) ?? 0) + n;
      totals.set(id, calls);
      c.toolCalls += n;
      if (
        !c.topTool ||
        calls > c.topTool.calls ||
        (calls === c.topTool.calls && name < c.topTool.name)
      )
        c.topTool = { name, calls };
    }
  }
  return chats;
};

/** Local midnight of a `YYYY-MM-DD` day (calendar arithmetic, DST-safe). */
const dateOf = (day: string): Date => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
};
const addDays = (day: string, n: number): string => {
  const d = dateOf(day);
  d.setDate(d.getDate() + n);
  return localDay(d.getTime());
};
/** The Monday of `day`'s week. */
const mondayOf = (day: string): string => addDays(day, -((dateOf(day).getDay() + 6) % 7));
const daysBetween = (from: string, to: string): number =>
  Math.round((dateOf(to).getTime() - dateOf(from).getTime()) / 86_400_000);

/**
 * The precomputed `stats_all_*` sums have no session column. Filtering by
 * project or excluding moved chats requires the original sessions' rows.
 */
const sources = (perSession: boolean) =>
  perSession
    ? {
        days: `(SELECT day, model, user_messages + assistant_messages AS messages, input_tokens,
            output_tokens, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens,
            session_id FROM stats_days)`,
        hours: 'stats_hours',
        tools: 'stats_tools',
        agents: 'stats_agents',
        group: 'GROUP BY d.day, d.model',
        sum: (c: string) => `SUM(d.${c})`,
      }
    : {
        days: 'stats_all_days',
        hours: 'stats_all_hours',
        tools: 'stats_all_tools',
        agents: 'stats_all_agents',
        group: '',
        sum: (c: string) => `d.${c}`,
      };

export const queryAnalytics = (db: Db, q: AnalyticsQuery): Analytics => {
  const raw = db.raw;
  const to = localDay(q.now);
  const one = q.projectId !== undefined;
  // A move leaves a readable copy and its statistics on the source. Only
  // count the destination, including in the headline numbers and charts.
  const away = raw.prepare("SELECT 1 FROM moved_chats WHERE state = 'away' LIMIT 1").get()
    ? "AND d.session_id NOT IN (SELECT session_id FROM moved_chats WHERE state = 'away')"
    : '';
  const src = sources(one || !!away);
  const project = one
    ? `AND d.session_id IN (SELECT session_id FROM sessions WHERE project_id = ?) ${away}`
    : away;
  const projectParams = one ? [q.projectId as string] : [];

  let from: string;
  if (q.range === 'all') {
    const first = raw
      .prepare(
        `SELECT MIN(d.day) AS day FROM ${src.days} d
         WHERE d.day <= ? AND (d.messages > 0 OR d.input_tokens > 0 OR d.output_tokens > 0
           OR d.cache_read_tokens > 0 OR d.cache_creation_tokens > 0) ${project}`,
      )
      .get(to, ...projectParams)?.day as string | null | undefined;
    from = first ?? to;
  } else {
    from = addDays(to, -(RANGE_DAYS[q.range] - 1));
  }
  const bucket = q.range === 'all' && daysBetween(from, to) + 1 > MAX_DAY_BUCKETS ? 'week' : 'day';
  if (bucket === 'week') from = mondayOf(from);
  // The week of a day, worked out once per day (date arithmetic is the costly part).
  const weeks = new Map<string, string>();
  const keyOf =
    bucket === 'week'
      ? (day: string): string => {
          let week = weeks.get(day);
          if (week === undefined) weeks.set(day, (week = mondayOf(day)));
          return week;
        }
      : (day: string) => day;
  const keys: string[] = [];
  for (let k = keyOf(from); k <= to; k = addDays(k, bucket === 'week' ? 7 : 1)) keys.push(k);
  const index = new Map(keys.map((k, i) => [k, i]));

  /** `WHERE` for a table aliased `d` with a `day` (and, for one project, `session_id`) column. */
  const where = `d.day >= ? AND d.day <= ? ${project}`;
  const params = [from, to, ...projectParams];
  const all = (sql: string, extra: unknown[] = []): Row[] =>
    raw.prepare(sql).all(...(params as string[]), ...(extra as string[]));

  // ── one pass over the days: activity, KPIs and tokens by model ──
  const perDay = all(
    `SELECT d.day AS day, d.model AS model, ${src.sum('messages')} AS messages,
       ${src.sum('input_tokens')} AS input, ${src.sum('output_tokens')} AS output,
       ${src.sum('cache_read_tokens')} AS cache_read,
       ${src.sum('cache_creation_tokens')} AS cache_creation,
       ${src.sum('cache_creation_1h_tokens')} AS cache_creation_1h
     FROM ${src.days} d WHERE ${where} ${src.group}`,
  );
  const activity = keys.map((day) => ({ day, messages: 0, chatsStarted: 0 }));
  const activeDays = new Set<string>();
  let messages = 0;
  let outputTokens = 0;
  let allTokens = 0;
  let estimatedCostUsd = 0;
  const unpriced = new Set<string>();
  /** Each row's estimated cost (undefined: the model has no price), for the buckets below. */
  const rowCost = new Map<Row, number | undefined>();
  const byModel = new Map<
    string,
    {
      model: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      costUsd: number | null;
    }
  >();
  for (const r of perDay) {
    const day = r.day as string;
    const n = num(r.messages);
    messages += n;
    outputTokens += num(r.output);
    if (n > 0) activeDays.add(day);
    const i = index.get(keyOf(day));
    if (i !== undefined) activity[i]!.messages += n;
    const model = r.model as string;
    if (model === '') continue;
    const counts = countsOf(r);
    const rowTokens = tokensOf(counts);
    allTokens += rowTokens;
    const cost = costOf(model, counts);
    rowCost.set(r, cost);
    if (cost === undefined) {
      if (rowTokens > 0) unpriced.add(model);
    } else estimatedCostUsd += cost;
    const t = byModel.get(model) ?? {
      model,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreation: 0,
      costUsd: cost === undefined ? null : 0,
    };
    t.input += counts.input;
    t.output += counts.output;
    t.cacheRead += counts.cacheRead;
    t.cacheCreation += counts.cacheCreation;
    if (t.costUsd !== null && cost !== undefined) t.costUsd += cost;
    byModel.set(model, t);
  }
  for (const r of all(
    `SELECT d.first_day AS day, COUNT(*) AS n FROM stats_sessions d
     WHERE d.first_day >= ? AND d.first_day <= ? ${project} GROUP BY d.first_day`,
  )) {
    const i = index.get(keyOf(r.day as string));
    if (i !== undefined) activity[i]!.chatsStarted += num(r.n);
  }

  // ── tokens by model ──
  const totals = [...byModel.values()].sort(
    (a, b) => b.output - a.output || a.model.localeCompare(b.model),
  );
  const shown = totals.length > MAX_MODELS ? totals.slice(0, MAX_MODELS) : totals;
  const models = shown.map((t) => t.model);
  if (totals.length > MAX_MODELS) models.push(OTHER_MODEL);
  const slot = new Map(shown.map((t, i) => [t.model, i]));
  const tokenDays = keys.map((day) => ({ day, values: models.map(() => 0) }));
  // A slot without a price stays null: `Other` has one when any of its models has.
  const slotPriced = models.map((m, i) =>
    i === MAX_MODELS && totals.length > MAX_MODELS
      ? totals.slice(MAX_MODELS).some((t) => t.costUsd !== null)
      : byModel.get(m)?.costUsd !== null,
  );
  const costDays = keys.map((day) => ({
    day,
    values: slotPriced.map((priced): number | null => (priced ? 0 : null)),
  }));
  for (const r of perDay) {
    const model = r.model as string;
    if (model === '') continue;
    const i = index.get(keyOf(r.day as string));
    if (i === undefined) continue;
    const s = slot.get(model) ?? MAX_MODELS;
    tokenDays[i]!.values[s]! += num(r.output);
    const cost = rowCost.get(r);
    if (cost !== undefined) costDays[i]!.values[s] = (costDays[i]!.values[s] ?? 0) + cost;
  }

  // ── the chats in the range: the chats KPI, projects and topics (their titles) ──
  // Reuse the detailed scan when requested. Otherwise only chats overlapping
  // a range boundary need their individual days scanned.
  const usage = q.detailed ? readChatUsage(db, where, params) : undefined;
  const chatRows = usage
    ? Array.from(usage, ([id, c]) => ({ id, messages: c.messages }))
    : raw
        .prepare(
          `SELECT d.session_id AS id, d.messages AS messages FROM stats_sessions d
       WHERE d.first_day >= ? AND d.last_day <= ? AND d.messages > 0 ${project}
       UNION ALL
       SELECT d.session_id AS id, SUM(d.user_messages + d.assistant_messages) AS messages
       FROM stats_days d WHERE ${where} AND d.session_id IN (SELECT session_id FROM stats_sessions
         WHERE first_day <= ? AND last_day >= ? AND (first_day < ? OR last_day > ?))
       GROUP BY d.session_id HAVING messages > 0`,
        )
        .all(...([...params, ...params, to, from, from, to] as string[]));
  const known = chatIndex(q.chats?.() ?? chatsFromDb(db));
  // Chats the corpus does not know yet (indexed a moment ago) are read from the database.
  const unknown = chatRows.map((r) => r.id as string).filter((id) => !known.has(id));
  const late = new Map(chatsFromDb(db, unknown).map((c) => [c.sessionId, c]));
  const names = new Map(db.listProjects().map((p) => [p.projectId, p.displayName]));
  type ProjectTotal = { projectId: string; name: string; messages: number; chats: number };
  const byProject = new Map<string, ProjectTotal>();
  const titles: string[] = [];
  const counted: string[] = [];
  const detailedChats: AnalyticsChat[] = [];
  for (const r of chatRows) {
    const chat = known.get(r.id as string) ?? late.get(r.id as string);
    if (!chat) continue;
    const id = chat.projectId;
    const p = byProject.get(id) ?? {
      projectId: id,
      name: names.get(id) ?? chat.projectName,
      messages: 0,
      chats: 0,
    };
    const details = usage?.get(chat.sessionId);
    if (details) {
      details.title = chat.title.slice(0, 240);
      details.projectId = id;
      details.projectName = p.name;
      detailedChats.push(details);
      if (!details.messages) continue; // tokens from a subagent or an older, compacted reply
    }
    if (!p.chats) byProject.set(id, p);
    p.messages += num(r.messages);
    p.chats++;
    titles.push(chat.title);
    counted.push(chat.sessionId);
  }
  const chats = titles.length;
  const projects = [...byProject.values()]
    .sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name))
    .slice(0, TOP);

  // ── tools, subagents ──
  const rankLimit = q.detailed ? RANK_LIMIT + 1 : TOP;
  const tools = all(
    `SELECT d.tool AS name, SUM(d.calls) AS calls FROM ${src.tools} d WHERE ${where}
     GROUP BY d.tool HAVING calls > 0 ORDER BY calls DESC, name LIMIT ${rankLimit}`,
  ).map((r) => ({ name: r.name as string, calls: num(r.calls) }));
  const agents = all(
    `SELECT d.agent_type AS type, SUM(d.calls) AS calls FROM ${src.agents} d WHERE ${where}
     GROUP BY d.agent_type HAVING calls > 0 ORDER BY calls DESC, type LIMIT ${rankLimit}`,
  ).map((r) => ({ type: r.type as string, calls: num(r.calls) }));

  // ── weekday × hour ──
  const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const r of all(
    `SELECT CAST(strftime('%w', d.day) AS INTEGER) AS wd, d.hour AS hour, SUM(d.messages) AS n
     FROM ${src.hours} d WHERE ${where} GROUP BY wd, hour`,
  )) {
    const hour = num(r.hour);
    if (hour < 0 || hour > 23) continue;
    heatmap[(num(r.wd) + 6) % 7]![hour]! += num(r.n); // SQLite's 0 is Sunday; ours is Monday
  }

  // ── topics ──
  const byTopic = q.topics && {
    enabled: q.topics.enabled,
    working: q.topics.working,
    sorted: q.topics.sorted,
    total: q.topics.total,
    ...(q.topics.paused ? { paused: q.topics.paused } : {}),
    ...(q.topics.enabled
      ? topicRows(
          q.topics,
          counted,
          {
            tokens: new Map(totals.map((t) => [t.model, tokensOf(t)])),
            costUsd: estimatedCostUsd,
            priced: new Set(totals.filter((t) => t.costUsd !== null).map((t) => t.model)),
          },
          raw
            .prepare(
              `SELECT t.topic AS topic, d.model AS model, SUM(d.input_tokens) AS input,
                 SUM(d.output_tokens) AS output, SUM(d.cache_read_tokens) AS cache_read,
                 SUM(d.cache_creation_tokens) AS cache_creation,
                 SUM(d.cache_creation_1h_tokens) AS cache_creation_1h
               FROM stats_days d JOIN chat_topics t ON t.session_id = d.session_id
               WHERE ${where} AND d.model <> '' AND t.version = ? AND t.topic IS NOT NULL
               GROUP BY t.topic, d.model`,
            )
            .all(...params, TOPICS_VERSION),
        )
      : { rows: [], waiting: 0, codex: 0 }),
  };

  const busiest = projects[0];
  const words = titleWords(titles);
  const details =
    q.detailed &&
    analyticsDetails(detailedChats, {
      activeDays: [...activeDays].sort(),
      tools,
      agents,
      topics: rankedWords(words, Infinity, true),
      titles: words.titles,
      modelDays: perDay
        .filter((r) => r.model !== '' && tokensOf(countsOf(r)) > 0)
        .map((r) => ({
          day: r.day as string,
          model: r.model as string,
          output: num(r.output),
          costUsd: rowCost.get(r) ?? null,
        })),
    });
  return {
    range: q.range,
    ...(q.projectId === undefined ? {} : { projectId: q.projectId }),
    from,
    to,
    bucket,
    kpis: {
      chats,
      messages,
      outputTokens,
      tokens: allTokens,
      estimatedCostUsd,
      unpricedModels: [...unpriced].sort(),
      activeDays: activeDays.size,
      busiestProject: busiest
        ? { projectId: busiest.projectId, name: busiest.name, messages: busiest.messages }
        : null,
    },
    activity,
    tokens: { models, days: tokenDays, costDays, totals },
    projects,
    tools: tools.slice(0, TOP),
    agents: agents.slice(0, TOP),
    heatmap,
    topics: rankedWords(words, TOPICS),
    ...(byTopic ? { byTopic } : {}),
    pending: pendingStats(db, away),
    ...(details ? { details } : {}),
  };
};

/**
 * The chats of the range by topic. `sums`: the sorted chats' tokens by topic
 * and model. What has no topic is what the sorted chats leave of the totals, so
 * the rows always add up to the rest of Analytics.
 */
const topicRows = (
  topics: TopicsSnapshot,
  chats: readonly string[],
  totals: { tokens: ReadonlyMap<string, number>; costUsd: number; priced: ReadonlySet<string> },
  sums: readonly Row[],
): Pick<AnalyticsTopics, 'rows' | 'waiting' | 'codex'> => {
  type TopicRow = AnalyticsTopics['rows'][number];
  const rows = new Map<string, TopicRow>();
  const rowOf = (topic: string, name: string): TopicRow => {
    let row = rows.get(topic);
    if (!row) rows.set(topic, (row = { topic, name, chats: 0, tokens: 0, costUsd: null }));
    return row;
  };
  const none: TopicRow = { topic: null, name: '', chats: 0, tokens: 0, costUsd: null };
  let waiting = 0;
  let codex = 0;
  for (const id of chats) {
    const topic = topics.topics.get(id);
    const name = topic === undefined ? undefined : topicName(topic);
    if (topic !== undefined && name !== undefined) {
      rowOf(topic, name).chats++;
      continue;
    }
    none.chats++;
    if (isCodexSession(id)) codex++;
    else if (topics.waiting.has(id)) waiting++;
  }
  const left = new Map(totals.tokens);
  let costLeft = totals.costUsd;
  for (const r of sums) {
    const topic = r.topic as string;
    const name = topicName(topic);
    if (name === undefined) continue;
    const model = r.model as string;
    const counts = countsOf(r);
    const tokens = tokensOf(counts);
    if (tokens === 0) continue;
    const row = rowOf(topic, name);
    row.tokens += tokens;
    left.set(model, (left.get(model) ?? 0) - tokens);
    const cost = costOf(model, counts);
    if (cost === undefined) continue;
    row.costUsd = (row.costUsd ?? 0) + cost;
    costLeft -= cost;
  }
  for (const [model, tokens] of left) {
    none.tokens += tokens;
    // The rounding of the subtractions above is far below a cent, but may go under zero.
    if (tokens > 0 && totals.priced.has(model)) none.costUsd = Math.max(0, costLeft);
  }
  const sorted = [...rows.values()].sort(
    (a, b) =>
      (b.costUsd ?? 0) - (a.costUsd ?? 0) ||
      b.tokens - a.tokens ||
      b.chats - a.chats ||
      a.name.localeCompare(b.name),
  );
  if (none.chats > 0 || none.tokens > 0) sorted.push(none);
  return { rows: sorted, waiting, codex };
};

/**
 * Indexed chats still without current statistics, for the "still gathering"
 * note: two counts instead of `countSessionsNeedingStats`'s join (statistics
 * exist only for indexed sessions, and go with them).
 */
const pendingStats = (db: Db, away: string): number => {
  const r = db.raw
    .prepare(
      `SELECT (SELECT COUNT(*) FROM sessions d WHERE indexed_modified IS NOT NULL ${away})
         - (SELECT COUNT(*) FROM stats_sessions d WHERE version >= ? ${away}) AS n`,
    )
    .get(STATS_VERSION);
  return Math.max(0, num(r?.n));
};

/**
 * English function words and the filler of chat titles; they say nothing
 * about what a chat was about. (Titles in other languages keep all words.)
 */
const STOP_WORDS = new Set(
  (
    'a about above after again against all also am an and any are aren as at be because been ' +
    'before being below between both but by can cannot could couldn did didn do does doesn ' +
    'doing don down during each few for from further get got had has have having he her here ' +
    'hers herself him himself his how however i if in into is isn it its itself just let lets ' +
    'like me more most my myself no nor not now of off on once only or other our ours out over ' +
    'own same she should so some such than that the their theirs them then there these they ' +
    'this those through to too under until up very was we were what when where which while who ' +
    'whom why will with without would you your yours yourself ' +
    // chat filler
    'please help hey hello thanks thank okay yes want need make use using way thing things ' +
    'something anything everything one two new chat claude untitled ' +
    "can't don't doesn't isn't it's i'm let's what's"
  ).split(/\s+/),
);

/** Titles change rarely: their words are kept, up to this many titles. */
const WORDS_CACHE_MAX = 20_000;
const wordsCache = new Map<string, readonly string[]>();

/** A title's distinct meaningful words (cached). */
const wordsOf = (title: string): readonly string[] => {
  const known = wordsCache.get(title);
  if (known) return known;
  const words = new Set<string>();
  for (const m of title
    .toLowerCase()
    .normalize('NFC')
    .matchAll(/\p{L}[\p{L}\p{N}'’_-]*/gu)) {
    const w = m[0].replace(/[’]/g, "'").replace(/['_-]+$/, '');
    if ([...w].length < 3 || STOP_WORDS.has(w)) continue;
    words.add(w);
  }
  if (wordsCache.size >= WORDS_CACHE_MAX) wordsCache.clear();
  const out = [...words];
  wordsCache.set(title, out);
  return out;
};

const titleWords = (titles: readonly string[]) => {
  const real = titles.filter((t) => t && t !== UNTITLED_TITLE);
  const counts = new Map<string, number>();
  for (const title of real) {
    for (const w of wordsOf(title)) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return { titles: real.length, counts };
};

const rankedWords = (
  { titles, counts }: ReturnType<typeof titleWords>,
  limit: number,
  raw = false,
) => {
  const min = titles >= 10 ? 2 : 1;
  return [...counts]
    .filter(([, n]) => raw || (n >= min && !(titles >= 5 && n === titles)))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word, chats]) => ({ word, chats }));
};

/**
 * The words that appear in the most titles (each counted once per title),
 * best first. Function words, numbers and words under 3 letters are left
 * out, and so is a word every one of five or more titles shares (a common
 * prefix tells nothing apart). With 10 titles or more, a word must appear
 * in at least two.
 */
export const topicWords = (titles: readonly string[], limit = TOPICS) =>
  rankedWords(titleWords(titles), limit);
