/** Optional per-chat usage and the wider rankings used to combine machines. */
import type {
  AnalyticsChat,
  AnalyticsDetails,
  AnalyticsProject,
  AnalyticsRuntime,
} from '@threadgarden/protocol';

const CHAT_LIMIT = 500;
export const RANK_LIMIT = 500;
const KIB = 1024;

const byCost = (a: AnalyticsChat, b: AnalyticsChat): number =>
  (b.costUsd ?? 0) - (a.costUsd ?? 0) ||
  b.tokens - a.tokens ||
  a.sessionId.localeCompare(b.sessionId);

/** Leave room for unpriced models and tool-heavy sessions in a long history. */
const candidates = (chats: AnalyticsChat[]): AnalyticsChat[] => {
  chats.sort(byCost);
  if (chats.length <= CHAT_LIMIT) return chats;
  const selected = new Set(chats.slice(0, 300));
  const add = (score: (c: AnalyticsChat) => number) => {
    const ranked = chats.filter((c) => !selected.has(c) && score(c) > 0);
    ranked.sort((a, b) => score(b) - score(a));
    for (const c of ranked.slice(0, 100)) selected.add(c);
  };
  add((c) => (c.topTool?.calls ?? 0) / Math.max(1, c.userMessages));
  add((c) => c.tokens);
  for (const c of chats) {
    if (selected.size === CHAT_LIMIT) break;
    selected.add(c);
  }
  return [...selected].sort(byCost);
};

const emptyUsage = () => ({
  chats: 0,
  messages: 0,
  tokens: 0,
  outputTokens: 0,
  costUsd: null as number | null,
});
const addChat = (total: ReturnType<typeof emptyUsage>, chat: AnalyticsChat): void => {
  if (chat.messages) total.chats++;
  total.messages += chat.messages;
  total.tokens += chat.tokens;
  total.outputTokens += chat.outputTokens;
  if (chat.costUsd !== null) total.costUsd = (total.costUsd ?? 0) + chat.costUsd;
};

/** Bound the extra payload even with long paths, model names or escaped text. */
const bounded = <T>(rows: T[], max: number, bytes: number): T[] => {
  for (let i = 0; i < rows.length; i++) {
    if (i === max) return rows.slice(0, i);
    bytes -= Buffer.byteLength(JSON.stringify(rows[i])) + 1;
    if (bytes < 0) return rows.slice(0, i);
  }
  return rows;
};

export const analyticsDetails = (
  chats: AnalyticsChat[],
  series: Pick<
    AnalyticsDetails,
    'modelDays' | 'activeDays' | 'tools' | 'agents' | 'topics' | 'titles'
  >,
): AnalyticsDetails => {
  const projects = new Map<string, AnalyticsProject>();
  const runtimes = new Map<AnalyticsChat['runtime'], AnalyticsRuntime>();
  for (const chat of chats) {
    const { projectId, projectName, runtime } = chat;
    let p = projects.get(projectId);
    if (!p) {
      p = { projectId, name: projectName, ...emptyUsage() };
      projects.set(projectId, p);
    }
    let r = runtimes.get(runtime);
    if (!r) {
      r = { runtime, ...emptyUsage() };
      runtimes.set(runtime, r);
    }
    addChat(p, chat);
    addChat(r, chat);
  }

  const rows = bounded(candidates(chats), CHAT_LIMIT, 768 * KIB);
  let truncated = false;
  const limit = <T>(values: T[], max = RANK_LIMIT, kib = 96) => {
    const kept = bounded(values, max, kib * KIB);
    if (kept.length < values.length) truncated = true;
    return kept;
  };
  const byTokens = [...projects.values()].sort(
    (a, b) => b.tokens - a.tokens || b.messages - a.messages || a.name.localeCompare(b.name),
  );
  const modelDays = limit(series.modelDays, 5000, 512);
  return {
    chats: rows,
    chatsTruncated: rows.length < chats.length,
    runtimes: [...runtimes.values()].sort((a, b) => a.runtime.localeCompare(b.runtime)),
    projects: limit(byTokens, RANK_LIMIT, 192),
    activeDays: limit(series.activeDays, 10000, 144),
    modelDays,
    ...(modelDays.length < series.modelDays.length ? { modelDaysTruncated: true } : {}),
    tools: limit(series.tools),
    agents: limit(series.agents),
    topics: limit(series.topics, 2000, 128),
    titles: series.titles,
    truncated,
  };
};
