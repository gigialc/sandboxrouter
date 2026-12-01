// Browser benchmark: what an agent that browses asks of a sandbox. A working browser in a stock image, three
// real pages, work in a page, a screenshot and five reloads. Writes a report for results/. See src/browser.ts.
//
// Run:  node --import tsx scripts/browser-bench.ts --providers daytona,modal --label home-eu \
//         --out results/browser-2026-12-01-home-eu.json
import { readFileSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { parseArgs } from "node:util";
import { browser, BROWSER_PAGES, BROWSER_RELOADS, BROWSER_VERSION, type BrowserReport } from "../src/browser.js";
import { benchmarksPublishable, CATALOG, DEFAULT_MEMORY_GB, DEFAULT_VCPU } from "../src/catalog.js";
import { contributor } from "../src/results.js";
import { Router } from "../src/router.js";
import type { ProviderId } from "../src/types.js";

const { values } = parseArgs({
  options: {
    providers: { type: "string" },
    runs: { type: "string", default: "3" },
    label: { type: "string" },
    by: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.providers) {
  console.error("usage: browser-bench.ts --providers a,b,c [--runs 3 --label L --by USER --out FILE]");
  process.exit(2);
}
const known = new Set<string>(CATALOG.map((c) => c.id));
const providers = values.providers.split(",").map((p) => p.trim()).filter(Boolean);
const unknown = providers.filter((p) => !known.has(p));
if (unknown.length) {
  console.error(`not in the catalog: ${unknown.join(", ")}`);
  process.exit(2);
}
const by = contributor(values.by);
const spec = { vcpu: DEFAULT_VCPU, memoryGb: DEFAULT_MEMORY_GB };
const runs = Number(values.runs);

const rows = await browser({
  router: new Router({ ledger: false }),
  providers: providers as ProviderId[],
  runs,
  spec,
  onProgress: (m) => console.error(m),
});

const report: BrowserReport = {
  tool: "sandboxrouter-browser",
  version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
  task: BROWSER_VERSION,
  date: new Date().toISOString(),
  ...(values.label ? { label: values.label } : {}),
  ...(by ? { by } : {}),
  spec,
  runs,
  pages: BROWSER_PAGES.length,
  reloads: BROWSER_RELOADS,
  node: process.version,
  platform: `${platform()}-${arch()}`,
  // A provider whose sandboxes never started here says nothing about its browser: that is this account's setup
  // (a missing key or package, a spent trial), so it is left out of the report.
  rows: rows.filter((r) => benchmarksPublishable(r.provider as ProviderId) && !(r.sessions.length === 0 && (r.failedAt?.create ?? 0) === r.failures)),
};
const file = values.out ?? `sandboxrouter-browser-${report.date.slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}.json`;
writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
console.log(`\n| Provider | Browser ready | Launch | Page | Reload | Page work | Screenshot | Task | Task cost | Session cost | Sessions |\n|---|---|---|---|---|---|---|---|---|---|---|`);
const ms = (v?: number) => (v === undefined ? "n/a" : `${v} ms`);
const usd = (v?: number) => (v === undefined ? "n/a" : `$${v.toFixed(6)}`);
for (const r of [...rows].sort((a, b) => (a.taskMs ?? Infinity) - (b.taskMs ?? Infinity))) {
  const stopped = r.failedAt ? ` (stopped at ${Object.entries(r.failedAt).map(([k, n]) => `${k} ×${n}`).join(", ")})` : "";
  console.log(`| ${r.provider} | ${ms(r.readyMs)} | ${ms(r.launchMs)} | ${ms(r.pageMs)} | ${ms(r.reloadMs)} | ${ms(r.workMs)} | ${ms(r.screenshotMs)} | ${ms(r.taskMs)} | ${usd(r.taskUsd)} | ${usd(r.sessionUsd)} | ${r.sessions.length}/${runs}${stopped} |`);
}
console.log(`\nsaved ${file}`);
process.exit(0);
