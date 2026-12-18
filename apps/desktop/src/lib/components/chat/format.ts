import { usd as roughUsd } from '#lib/components/analytics/format.js';

/** Compact token counts: 950, 12.3k, 1.2M. */
export const tokens = (n: number): string => {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

/** US-dollar cost with enough precision for small amounts. */
export const usd = (n: number): string => `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}`;

/** A chat's estimated cost, as rough as Analytics shows it: ≈ $1.23, ≈ $42, < $0.01. */
export const estimateText = (n: number): string =>
  n > 0 && n < 0.01 ? roughUsd(n) : `≈ ${roughUsd(n)}`;

/** What the estimate is, and the models it leaves out. */
export const estimateTitle = (unpricedModels: readonly string[] = [], team = false): string =>
  [
    ...(team ? ['Claude and Codex together.'] : []),
    'Estimated at API list prices, subagents included. Not what your plan costs.',
    ...(unpricedModels.length > 0 ? [`Not priced: ${unpricedModels.join(', ')}`] : []),
  ].join(' ');

/** 850 ms, 12.3 s, 4m 05s. */
export const duration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, '0')}s`;
};

/** A running clock in whole seconds: 42s, 3m 05s, 1h 02m. */
export const elapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};
