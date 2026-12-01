import { describe, expect, it } from "vitest";
import { marketBest, marketSeries, withMarketDay, type MarketDay } from "../src/market.js";

const day = (date: string, costs: MarketDay["costs"]): MarketDay => ({ date, runs: 10, costs });

describe("marketSeries", () => {
  it("ends at the sum of each job's median cost", () => {
    const s = marketSeries([day("2026-12-02", { a: { short: 0.001, python: 0.002, repo: 0.01 }, b: { short: 0.003, python: 0.004, repo: 0.03 } })]);
    expect(s).toEqual([{ date: "2026-12-02", usd: 0.025, providers: 2, matched: 0 }]);
  });

  it("moves when a provider gets slower or faster, by the geometric mean of the matched changes", () => {
    const s = marketSeries([
      day("2026-12-02", { a: { short: 0.001 }, b: { short: 0.004 } }),
      // a costs twice as much, b half: the two cancel.
      day("2026-12-03", { a: { short: 0.002 }, b: { short: 0.002 } }),
      // Both double.
      day("2026-12-04", { a: { short: 0.004 }, b: { short: 0.004 } }),
    ]);
    expect(s.map((p) => p.usd)).toEqual([0.002, 0.002, 0.004]);
    expect(s.map((p) => p.matched)).toEqual([0, 2, 2]);
  });

  it("does not move when a provider is missing for a day", () => {
    const s = marketSeries([
      day("2026-12-02", { cheap: { short: 0.001 }, dear: { short: 0.009 } }),
      day("2026-12-03", { dear: { short: 0.009 } }),
      day("2026-12-04", { cheap: { short: 0.001 }, dear: { short: 0.009 } }),
    ]);
    expect(new Set(s.map((p) => p.usd)).size).toBe(1);
    expect(s[1].providers).toBe(1);
  });

  it("is empty without measurements", () => {
    expect(marketSeries([])).toEqual([]);
    expect(marketSeries([day("2026-12-02", {})])).toEqual([]);
  });
});

describe("the stored days", () => {
  it("replaces a day measured twice and stays in date order", () => {
    const days = withMarketDay(withMarketDay([day("2026-12-03", { a: { short: 1 } })], day("2026-12-02", { a: { short: 2 } })), day("2026-12-03", { a: { short: 3 } }));
    expect(days.map((d) => [d.date, d.costs.a.short])).toEqual([["2026-12-02", 2], ["2026-12-03", 3]]);
  });

  it("names the cheapest provider that ran the whole basket", () => {
    const d = day("2026-12-02", { partial: { short: 0.0001 }, a: { short: 0.001, python: 0.002, repo: 0.01 }, b: { short: 0.001, python: 0.001, repo: 0.02 } });
    expect(marketBest(d)).toEqual({ provider: "a", usd: 0.013 });
    expect(marketBest(day("2026-12-02", { partial: { short: 0.0001 } }))).toBeUndefined();
  });
});
