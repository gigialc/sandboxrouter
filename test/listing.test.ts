import { describe, expect, it } from "vitest";
import { CATALOG, billedSize, hourlyCost, listingOrder, planLabel, shortName, tablePrice, unfit } from "../src/catalog.js";
import { changedSinceCheck, liveStatus } from "../src/conformance.js";

// Tables list providers for the default size, asked for explicitly.
const SIZE = { vcpu: 2, memoryGb: 4 };

describe("listing order", () => {
  it("lists open sign-ups cheapest first, then gated, then ones that can't take the size, then Docker", () => {
    const rows = listingOrder();
    const rank = (c: (typeof rows)[number]) => (c.local ? 3 : unfit(c.id, SIZE) ? 2 : c.access ? 1 : 0);
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1];
      const b = rows[i];
      expect(rank(a)).toBeLessThanOrEqual(rank(b));
      if (rank(a) === rank(b)) {
        const d = hourlyCost(a.id, SIZE) - hourlyCost(b.id, SIZE);
        expect(d < 0 || (d === 0 && a.id < b.id)).toBe(true);
      }
    }
    expect(rows.at(-1)!.id).toBe("docker");
    expect(rows.length).toBe(CATALOG.length);
  });

  it("puts a waitlisted provider after every open one that fits", () => {
    const ids = listingOrder().map((c) => c.id);
    const lastOpen = Math.max(...listingOrder().filter((c) => !c.local && !c.access && !unfit(c.id, SIZE)).map((c) => ids.indexOf(c.id)));
    expect(ids.indexOf("instabox")).toBeGreaterThan(lastOpen);
  });
});

describe("plan and billing", () => {
  it("labels plans", () => {
    expect(planLabel("e2b")).toBe("none");
    expect(planLabel("maritime")).toBe("$20/mo (credited)");
    expect(planLabel("cloudflare")).toBe("$5/mo");
    expect(planLabel("superserve")).toBe("maybe $20/mo (credited)");
  });

  it("gives every provider a billing model", () => {
    for (const c of CATALOG) expect(["allocated", "active-cpu", "active-cpu-memory"]).toContain(c.billing);
  });
});

describe("liveStatus", () => {
  const base = { provider: "e2b" as const, name: "E2B" };
  const run = { date: "2026-11-06T01:00:00Z", version: "0.2.0", passed: 14, failed: [], skipped: [], notRun: [], notes: [], steps: {} };
  it("says untested, passed or failing", () => {
    expect(liveStatus({ ...base, run: null })).toEqual({ status: "untested", label: "not run yet" });
    expect(liveStatus({ ...base, run })).toEqual({ status: "passed", label: "passed, last checked 2026-11-06", checked: "2026-11-06" });
    expect(liveStatus({ ...base, run: { ...run, failed: [{ step: "create" }] } })).toMatchObject({ status: "failing", label: "failed 1 step, last checked 2026-11-06" });
  });

  const changelog = [
    "## 0.20.0 (2026-12-04)", "### Changed", "- **E2B: a new SDK.** Sandboxes start differently.", "- **Routing only uses providers you gave an image for.**",
    "### Added", "- **E2B: something new.**",
    "## 0.3.0 (2026-11-06)", "### Fixed", "- **E2B: fixed on the day of the check.**",
    "## 0.2.0 (2026-11-04)", "### Fixed", "- **E2B: fixed before the check.**",
  ].join("\n");
  it("flags a check that is older than a released change to that provider", () => {
    expect(changedSinceCheck(changelog, { id: "e2b", name: "E2B" }, "2026-11-06T01:00:00Z")).toEqual(["0.20.0"]);
    expect(changedSinceCheck(changelog, { id: "daytona", name: "Daytona" }, "2026-11-06")).toEqual([]);
    expect(changedSinceCheck(changelog, { id: "e2b", name: "E2B" }, "2026-12-04")).toEqual([]);
    expect(liveStatus({ ...base, run }, changelog)).toEqual({
      status: "passed", label: "passed, last checked 2026-11-06; changed in 0.20.0, not re-checked", checked: "2026-11-06", changedSince: ["0.20.0"],
    });
  });
  it("matches a provider by id or by its name without \"Sandbox\"", () => {
    const log = "## 0.20.0 (2026-12-04)\n### Changed\n- **Vercel: `@vercel/sandbox` 5.** x\n- **AgentCore: y.** z";
    expect(changedSinceCheck(log, { id: "vercel", name: "Vercel Sandbox" }, "2026-11-13")).toEqual(["0.20.0"]);
    expect(changedSinceCheck(log, { id: "agentcore", name: "Amazon Bedrock AgentCore Code Interpreter" }, "2026-11-13")).toEqual(["0.20.0"]);
  });
});

describe("billedSize", () => {
  it("names the bigger fixed size a price is for", () => {
    // Cloudflare has no 2 vCPU / 4 GB instance: the request rents standard-3, and that is what the price is for.
    expect(billedSize("cloudflare", { vcpu: 2, memoryGb: 4 })).toEqual({ vcpu: 2, memoryGb: 8 });
    const c = CATALOG.find((x) => x.id === "cloudflare")!;
    expect(hourlyCost("cloudflare", { vcpu: 2, memoryGb: 4 })).toBeCloseTo(2 * c.pricing.vcpuHour + 8 * c.pricing.gbHour);
    expect(billedSize("boat", { vcpu: 1, memoryGb: 2 })).toEqual({ vcpu: 2, memoryGb: 4 });
  });
  it("is null when the price is for the size asked for", () => {
    expect(billedSize("modal", { vcpu: 2, memoryGb: 4 })).toBeNull();
    expect(billedSize("boat", { vcpu: 2, memoryGb: 4 })).toBeNull();
    expect(billedSize("e2b", { vcpu: 2, memoryGb: 4 })).toBeNull();
  });
});

describe("tablePrice: one source for the README and the site", () => {
  it("prices a default-image provider at the asked size and says it needs your own image", () => {
    const e2b = tablePrice("e2b", SIZE);
    expect(e2b).toMatchObject({ unfit: null, ownImage: true });
    expect(e2b.usd).toBeGreaterThan(0);
    // Without an image the router skips it at this size, which is what `unfit` alone reports.
    expect(unfit("e2b", SIZE)).toMatch(/^default image/);
  });
  it("reports a size the provider cannot run, and a plain price otherwise", () => {
    expect(tablePrice("azure", SIZE).unfit).toBe("max 1 vCPU");
    expect(tablePrice("modal", SIZE)).toEqual({ usd: hourlyCost("modal", SIZE), unfit: null });
    expect(tablePrice("cloudflare", SIZE).billedAs).toEqual({ vcpu: 2, memoryGb: 8 });
  });
  it("names every hosted provider for the README's list", () => {
    expect(shortName("vercel")).toBe("Vercel");
    expect(shortName("langsmith")).toBe("LangSmith");
    expect(shortName("alibaba")).toBe("Alibaba Cloud Agent Sandbox");
    for (const c of CATALOG) expect(shortName(c.id).length).toBeGreaterThan(0);
  });
});
