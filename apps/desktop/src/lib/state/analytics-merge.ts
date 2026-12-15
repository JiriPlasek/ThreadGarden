import type { Analytics, AnalyticsProject, AnalyticsRuntime } from '@threadgarden/protocol';

export type AnalyticsSource = {
  machineId: string;
  machineName: string;
  local: boolean;
  data: Analytics;
};

type Project = Analytics['projects'][number] & { machineId: string };
export type AnalyticsSummary = Omit<Analytics, 'projects' | 'details'> & {
  projects: Project[];
  projectTokens: (AnalyticsProject & { machineId: string })[];
  runtimes: AnalyticsRuntime[];
  activeDaysKnown: boolean;
};

const sum = (rows: readonly Analytics[], read: (a: Analytics) => number) =>
  rows.reduce((total, row) => total + read(row), 0);

/** Calendar arithmetic only. Preserve the service's day, regardless of the viewer's time zone. */
const monday = (day: string): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
};

const ranked = (pairs: [string, number][], limit = 10) => {
  const counts = new Map<string, number>();
  for (const [label, n] of pairs) counts.set(label, (counts.get(label) ?? 0) + n);
  return [...counts].sort(([x, a], [y, b]) => b - a || x.localeCompare(y)).slice(0, limit);
};

const titleWords = (rows: Analytics[]): Analytics['topics'] => {
  const haveTitleCounts = rows.every((a) => a.details);
  const titles = sum(rows, (a) => a.details?.titles ?? 0);
  const words = ranked(
    rows.flatMap((a) =>
      (a.details?.topics ?? a.topics).map((w): [string, number] => [w.word, w.chats]),
    ),
    Infinity,
  );
  // Apply the service's common/rare word cutoffs to the combined corpus only.
  return words
    .filter(([, n]) => !haveTitleCounts || ((titles < 5 || n < titles) && (titles < 10 || n >= 2)))
    .slice(0, 20)
    .map(([word, chats]) => ({ word, chats }));
};

const runtimeTotals = (rows: Analytics[]): AnalyticsRuntime[] => {
  const totals = new Map<string, AnalyticsRuntime>();
  for (const a of rows) {
    for (const row of a.details?.runtimes ?? []) {
      const current = totals.get(row.runtime);
      if (!current) totals.set(row.runtime, { ...row });
      else {
        current.chats += row.chats;
        current.messages += row.messages;
        current.tokens += row.tokens;
        current.outputTokens += row.outputTokens;
        if (row.costUsd !== null) current.costUsd = (current.costUsd ?? 0) + row.costUsd;
      }
    }
  }
  return [...totals.values()].sort(
    (a, b) => b.tokens - a.tokens || a.runtime.localeCompare(b.runtime),
  );
};

const other = 'Other';
const completeSeries = (a: Analytics) => a.details && !a.details.modelDaysTruncated;

/** Re-rank the models globally before folding the long tail into Other. */
const mergeTokens = (
  rows: Analytics[],
  days: string[],
  bucket: (day: string) => string,
): Analytics['tokens'] => {
  const byModel = new Map<string, Analytics['tokens']['totals'][number]>();
  const folded = new Set([other]);
  for (const a of rows) {
    for (const t of a.tokens.totals) {
      // Older services have already folded some models. Keep those models
      // together across machines so the chart cannot show a partial series.
      if (!completeSeries(a) && !a.tokens.models.includes(t.model)) folded.add(t.model);
      const existing = byModel.get(t.model);
      if (!existing) byModel.set(t.model, { ...t });
      else {
        existing.input += t.input;
        existing.output += t.output;
        existing.cacheRead += t.cacheRead;
        existing.cacheCreation += t.cacheCreation;
        if (t.costUsd != null) existing.costUsd = (existing.costUsd ?? 0) + t.costUsd;
      }
    }
  }
  const totals = [...byModel.values()].sort(
    (a, b) => b.output - a.output || a.model.localeCompare(b.model),
  );
  const models = totals
    .filter((t) => !folded.has(t.model))
    .slice(0, 4)
    .map((t) => t.model);
  const slots = new Map(models.map((model, i) => [model, i]));
  const tail = models.length;
  if (totals.length > tail) models.push(other);
  const priced = new Set(
    totals.filter((t) => t.costUsd != null).map((t) => slots.get(t.model) ?? tail),
  );
  const output = days.map((day) => ({ day, values: models.map(() => 0) }));
  const costs = days.map((day) => ({
    day,
    values: models.map((_, i): number | null => (priced.has(i) ? 0 : null)),
  }));
  const dayIndex = new Map(days.map((day, i) => [day, i]));
  const add = (day: string, model: string, n: number, cost?: number | null) => {
    const index = dayIndex.get(bucket(day));
    const slot = slots.get(model) ?? tail;
    if (index === undefined || slot >= models.length) return;
    output[index]!.values[slot]! += n;
    if (cost != null) costs[index]!.values[slot] = (costs[index]!.values[slot] ?? 0) + cost;
  };
  for (const a of rows) {
    if (a.details && completeSeries(a)) {
      for (const t of a.details.modelDays) add(t.day, t.model, t.output, t.costUsd);
    } else {
      for (const d of a.tokens.days)
        d.values.forEach((value, i) => add(d.day, a.tokens.models[i]!, value));
      for (const d of a.tokens.costDays ?? [])
        d.values.forEach((value, i) => add(d.day, a.tokens.models[i]!, 0, value));
    }
  }
  return {
    models,
    days: output,
    totals,
    ...(rows.some((a) => a.tokens.costDays) ? { costDays: costs } : {}),
  };
};

/** The unmodified single-service answer remains usable on older installations. */
export const mergeAnalytics = (sources: AnalyticsSource[]): AnalyticsSummary | null => {
  if (sources.length === 0) return null;
  const rows = sources.map((s) => s.data);
  const first = rows[0]!;
  const projects = sources
    .flatMap((s) => s.data.projects.map((p) => ({ ...p, machineId: s.machineId })))
    .sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name))
    .slice(0, 10);
  const projectTokens = sources
    .flatMap((s) => (s.data.details?.projects ?? []).map((p) => ({ ...p, machineId: s.machineId })))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  const runtimes = runtimeTotals(rows);
  // Sorting into topics is a separate, local opt-in. Never use a remote
  // machine's answer for the controls that change this PC's setting.
  const byTopic = sources.find((s) => s.local)?.data.byTopic;
  if (rows.length === 1)
    return { ...first, projects, projectTokens, runtimes, byTopic, activeDaysKnown: true };

  const start = rows.map((a) => a.from).sort()[0]!;
  const to = rows
    .map((a) => a.to)
    .sort()
    .at(-1)!;
  const weekly =
    rows.some((a) => a.bucket === 'week') ||
    (first.range === 'all' && Date.parse(to) - Date.parse(start) >= 120 * 86_400_000);
  const bucket = weekly ? monday : (day: string) => day;
  const activityByDay = new Map<string, Analytics['activity'][number]>();
  const active = new Set<string>();
  let activeDaysKnown = true;
  for (const a of rows) {
    // Daily rows always carry the full activity. Weekly charts need the
    // actual dates from each machine, which may be absent or truncated.
    if (a.bucket === 'week' && a.kpis.activeDays > 0) {
      if (a.details?.activeDays.length !== a.kpis.activeDays) activeDaysKnown = false;
      else for (const day of a.details.activeDays) active.add(day);
    }
    for (const row of a.activity) {
      const day = bucket(row.day);
      const combined = activityByDay.get(day) ?? { day, messages: 0, chatsStarted: 0 };
      combined.messages += row.messages;
      combined.chatsStarted += row.chatsStarted;
      activityByDay.set(day, combined);
      if (a.bucket === 'day' && row.messages > 0) active.add(row.day);
    }
  }
  const activity = [...activityByDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const tokens = mergeTokens(
    rows,
    activity.map((a) => a.day),
    bucket,
  );
  const unpriced = rows.flatMap(
    (a) =>
      a.kpis.unpricedModels ?? a.tokens.totals.filter((t) => t.costUsd == null).map((t) => t.model),
  );
  return {
    range: first.range,
    from: bucket(start),
    to,
    bucket: weekly ? 'week' : 'day',
    kpis: {
      chats: sum(rows, (a) => a.kpis.chats),
      messages: sum(rows, (a) => a.kpis.messages),
      outputTokens: sum(rows, (a) => a.kpis.outputTokens),
      tokens: sum(
        rows,
        (a) =>
          a.kpis.tokens ??
          a.tokens.totals.reduce(
            (n, t) => n + t.input + t.output + t.cacheCreation + t.cacheRead,
            0,
          ),
      ),
      estimatedCostUsd: sum(rows, (a) => a.kpis.estimatedCostUsd ?? 0),
      unpricedModels: [...new Set(unpriced)].sort(),
      activeDays: active.size,
      busiestProject: projects[0] ?? null,
    },
    activeDaysKnown,
    activity,
    tokens,
    projects,
    projectTokens,
    runtimes,
    byTopic,
    tools: ranked(
      rows.flatMap((a) =>
        (a.details?.tools ?? a.tools).map((t): [string, number] => [t.name, t.calls]),
      ),
    ).map(([name, calls]) => ({ name, calls })),
    agents: ranked(
      rows.flatMap((a) =>
        (a.details?.agents ?? a.agents).map((t): [string, number] => [t.type, t.calls]),
      ),
    ).map(([type, calls]) => ({ type, calls })),
    topics: titleWords(rows),
    heatmap: Array.from({ length: 7 }, (_, i) =>
      Array.from({ length: 24 }, (_, j) => sum(rows, (a) => a.heatmap[i]?.[j] ?? 0)),
    ),
    pending: sum(rows, (a) => a.pending),
  };
};
