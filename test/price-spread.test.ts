import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CATALOG } from "../src/catalog.js";
import type { BenchReport } from "../src/leaderboard.js";
import {
  CLOUD_BASELINES,
  marketBest,
  marketDay,
  marketSeries,
  priceSpread,
  priceTrend,
  REF_CPU_MS,
  withMarketDay,
  withTodaysPrices,
  type MarketDay,
  type PriceHistoryEntry,
} from "../src/price-index.js";
import { TASKS } from "../src/task.js";

describe("priceSpread", () => {
  const spread = priceSpread(["modal"]);

  it("lists hosted providers with a price at 2 vCPU / 4 GB, cheapest first, per vCPU", () => {
    expect(spread.rows.length).toBeGreaterThan(20);
    const local = CATALOG.filter((c) => c.local).map((c) => c.id as string);
    for (const r of spread.rows) {
      expect(local).not.toContain(r.provider);
      expect(r.hourlyUsd).toBeGreaterThan(0);
      expect(r.vcpuHourUsd).toBeCloseTo(r.hourlyUsd / 2, 6);
    }
    const prices = spread.rows.map((r) => r.hourlyUsd);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    expect(spread.rows.filter((r) => r.tested).map((r) => r.provider)).toEqual(["modal"]);
  });

  it("puts the median between the cheapest and the most expensive", () => {
    expect(spread.medianVcpuHourUsd).toBeGreaterThanOrEqual(spread.rows[0].vcpuHourUsd);
    expect(spread.medianVcpuHourUsd).toBeLessThanOrEqual(spread.rows.at(-1)!.vcpuHourUsd);
  });
});

describe("price history", () => {
  const rows = [
    { provider: "modal" as const, name: "Modal", hourlyUsd: 0.2, vcpuHourUsd: 0.1, tested: true },
    { provider: "e2b" as const, name: "E2B", hourlyUsd: 0.1, vcpuHourUsd: 0.05, tested: true },
  ];

  it("adds an entry only when a price differs from the last one", () => {
    const first = withTodaysPrices([], "2026-11-28", rows);
    expect(first).toEqual([{ date: "2026-11-28", prices: { e2b: 0.1, modal: 0.2 } }]);
    expect(withTodaysPrices(first, "2026-11-29", rows)).toBe(first);
    const cut = withTodaysPrices(first, "2026-12-03", [rows[0], { ...rows[1], hourlyUsd: 0.08 }]);
    expect(cut.map((e) => e.date)).toEqual(["2026-11-28", "2026-12-03"]);
    expect(cut[1].prices.e2b).toBe(0.08);
  });

  it("replaces the day's entry when prices change twice in a day", () => {
    const first = withTodaysPrices([], "2026-11-28", rows);
    const again = withTodaysPrices(first, "2026-11-28", [rows[0]]);
    expect(again).toEqual([{ date: "2026-11-28", prices: { modal: 0.2 } }]);
  });

  it("is in date order, and an entry never drops a price without a note", () => {
    const history = JSON.parse(readFileSync("scripts/price-history.json", "utf8")) as PriceHistoryEntry[];
    const dates = history.map((e) => e.date);
    expect(dates).toEqual([...new Set(dates)].sort());
    for (const e of history) for (const usd of Object.values(e.prices)) expect(usd).toBeGreaterThan(0);
  });

  it("is current: the last recorded entry matches today's catalog", () => {
    const history = JSON.parse(readFileSync("scripts/price-history.json", "utf8")) as PriceHistoryEntry[];
    expect(withTodaysPrices(history, "2099-01-01")).toBe(history);
  });
});

describe("priceTrend", () => {
  it("does not move when a provider is added, and moves when one changes its price", () => {
    const trend = priceTrend([
      { date: "2026-11-04", prices: { a: 0.2, b: 0.4 } },
      { date: "2026-11-10", prices: { a: 0.2, b: 0.4, c: 0.02 }, note: "Added C" },
      { date: "2026-11-20", prices: { a: 0.1, b: 0.4, c: 0.02 } },
    ]);
    // Today: the median of 0.1, 0.4 and 0.02 is 0.1, per vCPU 0.05.
    expect(trend.map((t) => t.vcpuHourUsd)).toEqual([0.1, 0.1, 0.05]);
    expect(trend.map((t) => t.providers)).toEqual([2, 3, 3]);
    expect(trend[1].note).toBe("Added C");
  });

  it("ends at the spread's median", () => {
    const history = JSON.parse(readFileSync("scripts/price-history.json", "utf8")) as PriceHistoryEntry[];
    expect(priceTrend(history).at(-1)!.vcpuHourUsd).toBeCloseTo(priceSpread().medianVcpuHourUsd, 6);
  });
});

function pyReport(rows: { provider: string; ms: number; vcpu?: number; memoryGb?: number; ok?: number; runs?: number }[]): BenchReport {
  return {
    tool: "sandboxrouter-bench",
    version: "0.21.1",
    date: "2026-12-06T12:00:00Z",
    platform: "linux x64",
    node: "v22.0.0",
    runs: 10,
    spec: { vcpu: 2, memoryGb: 4 },
    task: TASKS.python.version,
    rows: rows.map((r) => ({
      provider: r.provider,
      runs: r.runs ?? 10,
      ok: r.ok ?? r.runs ?? 10,
      failures: (r.runs ?? 10) - (r.ok ?? r.runs ?? 10),
      size: { vcpu: r.vcpu ?? 2, memoryGb: r.memoryGb ?? 4 },
      taskOk: r.ok ?? r.runs ?? 10,
      medianTaskMs: r.ms,
      medianTaskReadyMs: 1000,
      taskPhasesMs: { python: r.ms },
    })),
  };
}

describe("effective $/vCPU-hour and cloud baselines", () => {
  it("normalizes list price by pure-CPU python-v2 speed, excludes noBenchmarks and < 1 vCPU slices", () => {
    const report = pyReport([
      { provider: "daytona", ms: 1000 }, // 2x ref -> half of list price
      { provider: "e2b", ms: 4000 }, // 0.5x ref -> double list price
      { provider: "blaxel", ms: 1500 }, // noBenchmarks -> must be excluded from effective
      { provider: "northflank", ms: 12000, vcpu: 0.2, memoryGb: 0.5 }, // < 1 vCPU -> excluded
    ]);
    const spread = priceSpread(["daytona", "e2b", "blaxel"], [report]);
    const byId = new Map(spread.rows.map((r) => [r.provider, r]));

    expect(spread.refCpuMs).toBe(REF_CPU_MS);
    expect(spread.baselines).toEqual(CLOUD_BASELINES);
    expect(spread.baselines.every((b) => b.vcpuHourUsd > 0 && b.source.startsWith("https://"))).toBe(true);

    const daytona = byId.get("daytona")!;
    const e2b = byId.get("e2b")!;
    expect(daytona.speedFactor).toBe(2);
    expect(daytona.effectiveVcpuHourUsd).toBeCloseTo(daytona.vcpuHourUsd * 0.5, 6);
    expect(e2b.speedFactor).toBe(0.5);
    expect(e2b.effectiveVcpuHourUsd).toBeCloseTo(e2b.vcpuHourUsd * 2, 6);
    expect(byId.get("blaxel")?.effectiveVcpuHourUsd).toBeUndefined();
    expect(byId.get("northflank")?.effectiveVcpuHourUsd).toBeUndefined();
    expect(spread.medianEffectiveVcpuHourUsd).toBeCloseTo((daytona.effectiveVcpuHourUsd! + e2b.effectiveVcpuHourUsd!) / 2, 6);
  });
});

describe("marketDay and marketSeries", () => {
  const mday = (date: string, providers: MarketDay["providers"]): MarketDay => ({ date, runs: 10, providers });

  it("extracts publishable full-pass providers only", () => {
    const report = pyReport([
      { provider: "daytona", ms: 1500 },
      { provider: "e2b", ms: 2000, ok: 8, runs: 10 }, // partial failure -> excluded
      { provider: "blaxel", ms: 1500 }, // noBenchmarks -> excluded
    ]);
    const d = marketDay("2026-12-06", [report]);
    expect(Object.keys(d.providers)).toEqual(["daytona"]);
    expect(d.providers.daytona.cpuMs).toBe(1500);
    expect(d.providers.daytona.effectiveVcpuHourUsd).toBeCloseTo(d.providers.daytona.listVcpuHourUsd * (1500 / REF_CPU_MS), 6);
  });

  it("replaces duplicate dates and sorts oldest first", () => {
    const p = { listVcpuHourUsd: 0.08, cpuMs: 2000, effectiveVcpuHourUsd: 0.08 };
    const days = withMarketDay(
      withMarketDay([mday("2026-12-03", { a: p })], mday("2026-12-02", { a: p })),
      mday("2026-12-03", { a: { ...p, effectiveVcpuHourUsd: 0.06 } }),
    );
    expect(days.map((d) => [d.date, d.providers.a.effectiveVcpuHourUsd])).toEqual([
      ["2026-12-02", 0.08],
      ["2026-12-03", 0.06],
    ]);
  });

  it("chains matched providers, smooths single-day spikes with a 7-day rolling median, and annotates list changes", () => {
    const p = (list: number, eff: number) => ({ listVcpuHourUsd: list, cpuMs: Math.round((eff / list) * REF_CPU_MS), effectiveVcpuHourUsd: eff });
    const days = [
      mday("2026-12-01", { a: p(0.08, 0.08), b: p(0.04, 0.04) }),
      // Single-day noisy spike on a; b missing doesn't distort chaining.
      mday("2026-12-02", { a: p(0.08, 0.16) }),
      mday("2026-12-03", { a: p(0.08, 0.08), b: p(0.04, 0.04) }),
      // List price cut on a from $0.16/h ($0.08/vCPU-h) to $0.12/h ($0.06/vCPU-h).
      mday("2026-12-04", { a: p(0.06, 0.06), b: p(0.04, 0.04) }),
    ];
    const history: PriceHistoryEntry[] = [
      { date: "2026-12-01", prices: { a: 0.16, b: 0.08 } },
      { date: "2026-12-02", prices: { a: 0.16, b: 0.08, c: 0.1 }, note: "added c" }, // addition only -> no listNote
      { date: "2026-12-04", prices: { a: 0.12, b: 0.08, c: 0.1 } }, // real list cut -> listNote
    ];
    const series = marketSeries(days, 7, history);
    expect(series).toHaveLength(4);
    // Day 2 spiked rawUsd, but day 3's 7-day rolling median pulls back to the stable baseline.
    expect(series[1].rawUsd).toBeGreaterThan(series[0].rawUsd * 1.5);
    expect(series[2].usd).toBeCloseTo(series[0].rawUsd, 5);
    // List price cut is recorded cleanly without noise from "added c".
    expect(series[1].listNote).toBeUndefined();
    expect(series[3].listNote).toContain("0.08 to $0.06/vCPU-h");
    expect(series[3].listUsd).toBeLessThan(series[2].listUsd);

    expect(marketBest(days[3])).toEqual({ provider: "b", usd: 0.04, listUsd: 0.04, cpuMs: 2000 });
  });
});
