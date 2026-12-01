// Adds one day of measurements to the market price file and rewrites its series.
//
// Run:  node --import tsx scripts/market-index.ts --reports DIR --date 2026-12-02 --into market.json
//
// DIR holds that day's bench reports (one per job in the basket). The day's costs are computed once, at
// today's prices, and stored; earlier days in the file are kept exactly as they were written.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CATALOG } from "../src/catalog.js";
import { loadReports } from "../src/leaderboard.js";
import { MARKET_BASKET, marketBest, marketDay, marketSeries, withMarketDay, type MarketDay } from "../src/market.js";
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

const before: MarketDay[] = existsSync(into) ? (JSON.parse(readFileSync(into, "utf8")).days ?? []) : [];
const versions = new Set<string>(MARKET_BASKET.map((j) => TASKS[j].version));
const day = marketDay(date, loadReports(dir).filter((r) => typeof r.task === "string" && versions.has(r.task)));
if (!Object.keys(day.costs).length) {
  console.error(`No finished basket jobs in ${dir}: nothing added for ${date}.`);
  process.exit(1);
}
const days = withMarketDay(before, day);
const latest = days.at(-1)!;
const best = marketBest(latest);
const names = Object.fromEntries(CATALOG.filter((c) => Object.keys(latest.costs).includes(c.id)).map((c) => [c.id, c.name]));
writeFileSync(
  into,
  `${JSON.stringify({ basket: MARKET_BASKET, series: marketSeries(days), best: best ? { ...best, name: names[best.provider] ?? best.provider } : null, names, days }, null, 2)}\n`,
);
console.log(`${into}: ${days.length} day${days.length > 1 ? "s" : ""}, ${Object.keys(day.costs).length} providers on ${date}`);
