import { median } from "./bench-store.js";
import { taskTable, type BenchReport } from "./leaderboard.js";
import { TASKS, type TaskKind } from "./task.js";

/**
 * The market price of sandbox compute: what it costs to get a fixed basket of work done, measured daily.
 *
 * Each day the same jobs run on every tested provider from the same place. A provider's cost for a job is
 * the time it really took (start included) at that provider's price and billing rules, so the number moves
 * when a provider gets faster or slower, changes a price, or changes how it bills. A day's costs are stored
 * as computed that day and never repriced.
 */
export const MARKET_BASKET = ["short", "python", "repo"] as const satisfies readonly TaskKind[];
export type MarketJob = (typeof MARKET_BASKET)[number];

/** What one day measured: each provider's cost per job in USD, and how many runs each number is the median of. */
export interface MarketDay {
  date: string;
  runs: number;
  /** provider → job → USD for one run of the job, start included. */
  costs: Record<string, Partial<Record<MarketJob, number>>>;
}

export interface MarketPoint {
  date: string;
  /** The basket's price level in USD: the sum of each job's median cost on the last day, chained back. */
  usd: number;
  /** Providers measured that day, and how many provider-and-job pairs it shares with the day before. */
  providers: number;
  matched: number;
}

/** One day's costs from that day's reports (one report per job in the basket). */
export function marketDay(date: string, reports: BenchReport[]): MarketDay {
  const costs: MarketDay["costs"] = {};
  for (const job of MARKET_BASKET) {
    for (const row of taskTable(reports, TASKS[job].version)) {
      // A job counts only when every run of it finished: a half-failed job has no price.
      if (row.ok < row.runs - row.limited || row.ok === 0) continue;
      (costs[row.provider] ??= {})[job] = Math.round(row.taskUsd * 1e9) / 1e9;
    }
  }
  const sorted = Object.fromEntries(Object.entries(costs).sort(([a], [b]) => a.localeCompare(b)));
  return { date, runs: Math.max(0, ...reports.map((r) => r.runs)), costs: sorted };
}

/** The history with a day added or replaced, oldest first. */
export function withMarketDay(days: MarketDay[], day: MarketDay): MarketDay[] {
  return [...days.filter((d) => d.date !== day.date), day].sort((a, b) => a.date.localeCompare(b.date));
}

const jobMedian = (day: MarketDay, job: MarketJob) => median(Object.values(day.costs).flatMap((c) => (c[job] !== undefined ? [c[job]! * 1e9] : [])));

/**
 * The series. The last point is the sum of each job's median cost across providers that day. Going back, each
 * step is scaled by the geometric mean of how the cost moved for every provider-and-job pair measured on both
 * days, so a provider that is missing one day (an outage, a key that expired) does not move the line by
 * leaving or rejoining. Days with nothing in common with the next carry the level across unchanged.
 */
export function marketSeries(days: MarketDay[]): MarketPoint[] {
  const usable = days.filter((d) => MARKET_BASKET.some((j) => jobMedian(d, j) !== undefined));
  if (!usable.length) return [];
  const last = usable.at(-1)!;
  const levels: number[] = new Array(usable.length);
  const matched: number[] = new Array(usable.length).fill(0);
  levels[usable.length - 1] = MARKET_BASKET.reduce((sum, j) => sum + (jobMedian(last, j) ?? 0), 0) / 1e9;
  for (let i = usable.length - 2; i >= 0; i--) {
    const logs: number[] = [];
    for (const [provider, jobs] of Object.entries(usable[i].costs)) {
      for (const job of MARKET_BASKET) {
        const before = jobs[job];
        const after = usable[i + 1].costs[provider]?.[job];
        if (before && after) logs.push(Math.log(before / after));
      }
    }
    matched[i + 1] = logs.length;
    levels[i] = levels[i + 1] * (logs.length ? Math.exp(logs.reduce((a, b) => a + b, 0) / logs.length) : 1);
  }
  return usable.map((d, i) => ({ date: d.date, usd: Math.round(levels[i] * 1e9) / 1e9, providers: Object.keys(d.costs).length, matched: matched[i] }));
}

/** Today's cheapest provider for the whole basket, among those that ran every job in it. */
export function marketBest(day: MarketDay | undefined): { provider: string; usd: number } | undefined {
  if (!day) return undefined;
  const full = Object.entries(day.costs)
    .filter(([, c]) => MARKET_BASKET.every((j) => c[j] !== undefined))
    .map(([provider, c]) => ({ provider, usd: Math.round(MARKET_BASKET.reduce((s, j) => s + c[j]!, 0) * 1e9) / 1e9 }))
    .sort((a, b) => a.usd - b.usd || a.provider.localeCompare(b.provider));
  return full[0];
}
