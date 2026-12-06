// Adds one day of pure-CPU (`python-v2`) measurements to market.json and rewrites its rolling 7-day series.
//
// Run:  node --import tsx scripts/market-index.ts --reports DIR --date 2026-12-07 --into market.json
//
// DIR holds that day's bench reports. Each day's effective $/vCPU-hour is computed once, at that day's
// catalog prices and measured CPU speed, and stored; earlier days are kept exactly as written.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CATALOG } from "../src/catalog.js";
import { loadReports } from "../src/leaderboard.js";
import {
  CLOUD_BASELINES,
  marketBest,
  marketDay,
  marketSeries,
  REF_CPU_MS,
  withMarketDay,
  type MarketDay,
  type PriceHistoryEntry,
} from "../src/price-index.js";
import { TASKS } from "../src/task.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const dir = arg("--reports");
const date = arg("--date");
const into = arg("--into");
if (!dir || !into || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error("usage: market-index.ts --reports DIR --date YYYY-MM-DD --into FILE");
  process.exit(2);
}

const existing = existsSync(into) ? JSON.parse(readFileSync(into, "utf8")) : undefined;
// Schema 2 stores per-provider effective $/vCPU-hour from `python-v2`; older schema 1 files start clean.
const before: MarketDay[] = existing?.schema === 2 && Array.isArray(existing.days) ? existing.days : [];
const reports = loadReports(dir).filter((r) => r.task === TASKS.python.version);
const day = marketDay(date, reports);
if (!Object.keys(day.providers).length) {
  console.error(`No finished ${TASKS.python.version} runs in ${dir}: nothing added for ${date}.`);
  process.exit(1);
}

const priceHistory: PriceHistoryEntry[] = existsSync("scripts/price-history.json")
  ? JSON.parse(readFileSync("scripts/price-history.json", "utf8"))
  : [];
const days = withMarketDay(before, day);
const latest = days.at(-1)!;
const best = marketBest(latest);
const names = Object.fromEntries(CATALOG.filter((c) => c.id in latest.providers).map((c) => [c.id, c.name]));

writeFileSync(
  into,
  `${JSON.stringify(
    {
      schema: 2,
      metric: "effective-vcpu-hour",
      task: TASKS.python.version,
      refCpuMs: REF_CPU_MS,
      windowDays: 7,
      baselines: CLOUD_BASELINES,
      series: marketSeries(days, 7, priceHistory),
      best: best ? { ...best, name: names[best.provider] ?? best.provider } : null,
      names,
      days,
    },
    null,
    2,
  )}\n`,
);
console.log(`${into}: ${days.length} day${days.length > 1 ? "s" : ""}, ${Object.keys(day.providers).length} providers on ${date}`);
