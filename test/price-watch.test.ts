import { describe, expect, it } from "vitest";
import { applyToCatalog, readChange } from "../scripts/price-proposals.js";
import { withTodaysPrices } from "../src/price-index.js";

const CATALOG_TEXT = `
  {
    id: "other",
    pricing: { vcpuHour: 0.05, gbHour: 0.0414, source: "https://other.example/pricing", checked: "2026-11-01" },
  },
  {
    id: "blaxel",
    name: "Blaxel",
    pricing: {
      vcpuHour: 0,
      gbHour: 0.0414,
      note: "billed on memory only ($0.0000115/GB-s), CPU scales with memory",
      source: "https://blaxel.ai/pricing",
      checked: "2026-11-04",
    },
    capabilities: [],
  },
`;

describe("readChange", () => {
  const pricing = { vcpuHour: 0, gbHour: 0.0414 };

  it("proposes the new price when one amount replaced the one the catalog price came from", () => {
    const r = readChange(pricing, ["$0.0000115", "$20", "$200"], ["$0.0000125", "$20", "$200"]);
    expect(r.unclear).toEqual([]);
    expect(r.unmatched).toEqual([]);
    expect(r.proposals).toEqual([{ field: "gbHour", from: 0.0414, to: 0.045, oldAmount: "$0.0000115", newAmount: "$0.0000125", unit: "per second" }]);
  });

  it("proposes nothing while the catalog's price is still on the page", () => {
    expect(readChange(pricing, ["$0.0000115", "$20"], ["$0.0000115", "$25", "$0.0000120"])).toEqual({ proposals: [], unclear: [], unmatched: [] });
  });

  it("leaves it to a person when the old amount is gone and no single amount replaced it", () => {
    const none = readChange(pricing, ["$0.0000115", "$20"], ["$20", "$900"]);
    expect(none.proposals).toEqual([]);
    expect(none.unclear).toHaveLength(1);
    const two = readChange(pricing, ["$0.0000115"], ["$0.0000125", "$0.0000135"]);
    expect(two.proposals).toEqual([]);
    expect(two.unclear).toHaveLength(1);
  });

  it("says so when a price was never on the page as written", () => {
    expect(readChange({ vcpuHour: 0.8 / 730, gbHour: 0.7 / 730 }, ["$0.80", "$0.70"], ["$0.90", "$0.70"])).toEqual({ proposals: [], unclear: [], unmatched: ["vcpuHour", "gbHour"] });
  });
});

describe("applyToCatalog", () => {
  const proposal = { field: "gbHour", from: 0.0414, to: 0.045, oldAmount: "$0.0000115", newAmount: "$0.0000125", unit: "per second" };

  it("edits only that provider's price, its note and the date it was checked", () => {
    const out = applyToCatalog(CATALOG_TEXT, "blaxel", [proposal], "2026-12-07")!;
    expect(out).toContain('gbHour: 0.045,\n      note: "billed on memory only ($0.0000125/GB-s), CPU scales with memory",');
    expect(out).toContain('checked: "2026-12-07"');
    expect(out).toContain('pricing: { vcpuHour: 0.05, gbHour: 0.0414, source: "https://other.example/pricing", checked: "2026-11-01" }');
  });

  it("edits nothing when the field is not the plain number it expects", () => {
    expect(applyToCatalog(CATALOG_TEXT, "blaxel", [{ ...proposal, from: 0.05 }], "2026-12-07")).toBeUndefined();
    expect(applyToCatalog(CATALOG_TEXT.replace("gbHour: 0.0414,\n      note", "gbHour: 0.0000115 * 3600,\n      note"), "blaxel", [proposal], "2026-12-07")).toBeUndefined();
    expect(applyToCatalog(CATALOG_TEXT, "nobody", [proposal], "2026-12-07")).toBeUndefined();
  });
});

describe("price history notes", () => {
  it("says what moved, what was added and what was removed", () => {
    const row = (provider: string, name: string, hourlyUsd: number) => ({ provider: provider as "modal", name, hourlyUsd, vcpuHourUsd: hourlyUsd / 2, tested: true });
    const first = withTodaysPrices([], "2026-11-28", [row("modal", "Modal", 0.2), row("e2b", "E2B", 0.1)]);
    expect(first[0].note).toBeUndefined();
    const next = withTodaysPrices(first, "2026-12-07", [row("modal", "Modal", 0.25), row("blaxel", "Blaxel", 0.17)]);
    expect(next[1].note).toBe("Modal $0.2 to $0.25; added Blaxel; removed E2B");
  });
});
